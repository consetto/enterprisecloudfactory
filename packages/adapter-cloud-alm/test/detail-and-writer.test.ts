import { MockAgent } from 'undici';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CloudAlmWorkItems, createCloudAlmClients } from '../src/index.ts';

const API = 'https://acme.eu10.alm.cloud.sap';
const PROJECT = '11111111-1111-4111-8111-111111111111';
const TASK = '22222222-2222-4222-8222-222222222222';
const DOCUMENT = '33333333-3333-4333-8333-333333333333';
const OTHER = '44444444-4444-4444-8444-444444444444';
const COMMENT = '55555555-5555-4555-8555-555555555555';
const TASKS = '/api/calm-tasks/v1';
const DOCUMENTS = '/api/calm-documents/v1';
const ref = { kind: 'task', id: TASK } as const;

const taskRecord = (change: Record<string, unknown> = {}) => ({
  id: TASK,
  projectId: PROJECT,
  type: 'CALMREQU',
  displayId: '3-49',
  title: 'Price promotions',
  status: 'CIPREQUOPEN',
  subStatus: 'CREATED',
  approvalState: null,
  assigneeId: null,
  tags: ['Sales'],
  lastChangedTimestamp: '2026-10-31T13:12:36.039757900Z',
  description:
    '<p>As a sales manager I want <strong>promotions</strong>.</p><ul><li>Start &amp; end date</li></ul><img src="x.png">',
  ...change,
});

describe('Cloud ALM, one work item at a time', () => {
  let agent: MockAgent;
  let sent: { method: string; path: string; body: unknown }[];

  const port = (write: boolean) =>
    new CloudAlmWorkItems(
      createCloudAlmClients(
        { tenant: 'acme', region: 'eu10', clientId: 'id', clientSecret: 'secret' },
        { dispatcher: agent, create: write, update: write },
      ),
    );

  /** Answers a request once, and notes what was sent. */
  const answer = (method: string, path: string, status: number, body: unknown) =>
    agent
      .get(API)
      .intercept({ path, method })
      .reply(
        status,
        (request) => {
          sent.push({
            method,
            path,
            body: request.body ? JSON.parse(String(request.body)) : undefined,
          });
          return body as object;
        },
        { headers: { 'content-type': 'application/json' } },
      );

  beforeEach(() => {
    sent = [];
    agent = new MockAgent();
    agent.disableNetConnect();
    agent
      .get('https://acme.authentication.eu10.hana.ondemand.com')
      .intercept({ path: '/oauth/token', method: 'POST' })
      .reply(200, { access_token: 'tok', expires_in: 3600 })
      .persist();
  });

  afterEach(async () => {
    const unused = agent.pendingInterceptors().filter((each) => each.path !== '/oauth/token');
    expect(unused.map((each) => `${each.method} ${each.path}`)).toEqual([]);
    await agent.close();
  });

  describe('reading the detail', () => {
    it('returns the text of the description and of what is linked', async () => {
      answer('GET', `${TASKS}/tasks/${TASK}`, 200, taskRecord());
      answer('GET', `${TASKS}/tasks/${TASK}/documentAssignments`, 200, [
        { id: 'a', taskId: TASK, documentId: DOCUMENT },
        { id: 'b', taskId: TASK, documentId: DOCUMENT },
      ]);
      answer('GET', `${DOCUMENTS}/Documents/${DOCUMENT}`, 200, {
        uuid: DOCUMENT,
        displayId: '7-18',
        title: 'Technical design',
        documentTypeCode: 'TD',
        content: '<h2>Purpose</h2><p>Implements 3-49.</p><p><img src="a"><img src="b"></p>',
      });
      answer('GET', `${TASKS}/tasks/${TASK}/relations`, 200, [
        { id: 'r1', type: '0', relationTaskId: OTHER },
        { id: 'r2', type: '99', relationTaskId: OTHER },
        { id: 'r3', type: '2', relationTaskId: 'not-an-id' },
      ]);
      answer('GET', `${TASKS}/tasks/${TASK}/references`, 200, [
        { id: 'l1', name: 'Specification', url: 'https://example.com/spec' },
        // What is no address of the web is no link: a page would run it, or open a file.
        { id: 'l2', name: 'Click', url: 'javascript:alert(1)' },
        { id: 'l3', name: 'Share', url: 'file:///etc/passwd' },
        { id: 'l4', name: 'Data', url: 'data:text/html,<script>x</script>' },
        { id: 'l5', name: 'No address', url: 'see the ticket' },
      ]);

      const detail = await port(false).readDetail(ref);
      expect(detail).toMatchObject({
        title: 'Price promotions',
        description: 'As a sales manager I want promotions.\n\n- Start & end date',
        images: 1,
        documents: [
          {
            id: DOCUMENT,
            displayId: '7-18',
            title: 'Technical design',
            type: 'TD',
            text: 'Purpose\n\nImplements 3-49.',
            images: 2,
          },
        ],
        related: [{ relation: 'child', ref: { kind: 'task', id: OTHER } }],
        links: [{ name: 'Specification', url: 'https://example.com/spec' }],
      });
      expect(detail?.item).toMatchObject({ id: TASK, displayId: '3-49', type: 'CALMREQU' });
      // What nobody read is said (NFR-18).
      expect(detail?.notRead).toEqual([
        '1 image in the description: the interface of Cloud ALM does not return images',
        '2 images in document 7-18: the interface of Cloud ALM does not return images',
      ]);
    });

    it('says what it left out of a long document, and which document it could not read', async () => {
      answer('GET', `${TASKS}/tasks/${TASK}`, 200, taskRecord({ description: null }));
      answer('GET', `${TASKS}/tasks/${TASK}/documentAssignments`, 200, [
        { documentId: DOCUMENT },
        { documentId: OTHER },
      ]);
      answer('GET', `${DOCUMENTS}/Documents/${DOCUMENT}`, 200, {
        uuid: DOCUMENT,
        displayId: '7-1',
        title: 'Long',
        content: `<p>${'x'.repeat(20_500)}</p>`,
      });
      answer('GET', `${DOCUMENTS}/Documents/${OTHER}`, 403, {});
      answer('GET', `${TASKS}/tasks/${TASK}/relations`, 200, []);
      answer('GET', `${TASKS}/tasks/${TASK}/references`, 200, []);

      const detail = await port(false).readDetail(ref);
      expect(detail?.description).toBe('');
      expect(detail?.documents.map((document) => document.text.length)).toEqual([20_000]);
      expect(detail?.notRead).toEqual([
        'the last 500 characters of document 7-1',
        `a linked document that Cloud ALM does not show to ECF (${OTHER})`,
      ]);
    });

    it('reads one document as project knowledge, with when it was changed', async () => {
      answer('GET', `${DOCUMENTS}/Documents/${DOCUMENT}`, 200, {
        uuid: DOCUMENT,
        displayId: '7-20',
        title: 'Development guidelines',
        documentTypeCode: 'GL',
        modifiedAt: '2026-12-01T09:30:00Z',
        content: '<h2>Naming</h2><p>Classes start with ZCL_.</p><img src="a">',
      });
      expect(await port(false).readDocument(DOCUMENT)).toEqual({
        id: DOCUMENT,
        displayId: '7-20',
        title: 'Development guidelines',
        type: 'GL',
        text: 'Naming\n\nClasses start with ZCL_.',
        images: 1,
        changedAt: '2026-12-01T09:30:00Z',
        cut: 0,
      });
      answer('GET', `${DOCUMENTS}/Documents/${OTHER}`, 404, {});
      expect(await port(false).readDocument(OTHER)).toBeUndefined();
      // What is no id of Cloud ALM never becomes part of an address.
      expect(await port(false).readDocument('../Documents')).toBeUndefined();
    });

    it('returns nothing for a work item Cloud ALM does not have or show', async () => {
      answer('GET', `${TASKS}/tasks/${TASK}`, 404, {});
      expect(await port(false).readDetail(ref)).toBeUndefined();
      // What is no id of Cloud ALM never becomes part of an address.
      expect(await port(false).readDetail({ kind: 'task', id: '../projects' })).toBeUndefined();
    });
  });

  describe('writing', () => {
    it('is not there unless the connection was opened for creating and changing', () => {
      expect(port(false).writer).toBeUndefined();
      expect(port(true).writer).toBeDefined();
    });

    it('writes a comment and returns its id', async () => {
      answer('POST', `${TASKS}/tasks/${TASK}/comments`, 201, { id: COMMENT, taskId: TASK });
      expect(await port(true).writer?.putComment(ref, '<p>Review</p>')).toBe(COMMENT);
      expect(sent).toEqual([
        {
          method: 'POST',
          path: `${TASKS}/tasks/${TASK}/comments`,
          body: { text: '<p>Review</p>' },
        },
      ]);
    });

    it('changes a comment in place', async () => {
      answer('PATCH', `${TASKS}/tasks/comments/${COMMENT}`, 200, { id: COMMENT });
      expect(await port(true).writer?.putComment(ref, '<p>Again</p>', COMMENT)).toBe(COMMENT);
      expect(sent[0]?.body).toEqual({ text: '<p>Again</p>' });
    });

    it('finds its comment again by a text in it', async () => {
      const comments = [
        { id: 'c1', text: '<p>A person wrote this.</p>' },
        { id: COMMENT, text: '<p>… ECF run 42, stage review</p>' },
      ];
      answer('GET', `${TASKS}/tasks/${TASK}/comments`, 200, comments);
      answer('GET', `${TASKS}/tasks/${TASK}/comments`, 200, comments);
      const writer = port(true).writer;
      expect(await writer?.findComment(ref, 'ECF run 42, stage review')).toBe(COMMENT);
      expect(await writer?.findComment(ref, 'ECF run 43, stage review')).toBeUndefined();
    });

    it('adds a link once: Cloud ALM itself would take it twice', async () => {
      const link = { name: 'ECF run', url: 'https://ecf.example/runs/42' };
      answer('GET', `${TASKS}/tasks/${TASK}/references`, 200, []);
      answer('POST', `${TASKS}/tasks/${TASK}/references`, 201, { id: 'l1' });
      answer('GET', `${TASKS}/tasks/${TASK}/references`, 200, [
        { id: 'l1', ...link, name: 'Renamed' },
      ]);
      const writer = port(true).writer;
      await writer?.ensureLink(ref, link);
      await writer?.ensureLink(ref, link);
      expect(sent.filter((request) => request.method === 'POST')).toEqual([
        { method: 'POST', path: `${TASKS}/tasks/${TASK}/references`, body: link },
      ]);
    });

    it('adds a tag and keeps the tags people set', async () => {
      answer('GET', `${TASKS}/tasks/${TASK}`, 200, taskRecord({ tags: ['Sales', 'Wave 1'] }));
      answer('POST', `${TASKS}/tasks/updateTags`, 200, { taskId: TASK, tags: [] });
      answer(
        'GET',
        `${TASKS}/tasks/${TASK}`,
        200,
        taskRecord({ tags: ['Sales', 'Wave 1', 'ECF'] }),
      );
      expect(await port(true).writer?.ensureTag(ref, 'ECF')).toBe(true);
      expect(sent.find((request) => request.method === 'POST')?.body).toEqual({
        taskId: TASK,
        tags: ['Sales', 'Wave 1', 'ECF'],
      });
    });

    it('writes nothing for a tag that is there, in whatever capitals', async () => {
      answer('GET', `${TASKS}/tasks/${TASK}`, 200, taskRecord({ tags: ['ecf'] }));
      expect(await port(true).writer?.ensureTag(ref, 'ECF')).toBe(true);
      expect(sent.map((request) => request.method)).toEqual(['GET']);
    });

    it('says when Cloud ALM dropped the tag without an error', async () => {
      answer('GET', `${TASKS}/tasks/${TASK}`, 200, taskRecord({ tags: [] }));
      answer('POST', `${TASKS}/tasks/updateTags`, 200, { taskId: TASK, tags: ['ECF'] });
      answer('GET', `${TASKS}/tasks/${TASK}`, 200, taskRecord({ tags: [] }));
      expect(await port(true).writer?.ensureTag(ref, 'ECF')).toBe(false);
    });

    it('writes nothing to a feature: Cloud ALM offers no comments there (D26)', async () => {
      const feature = { kind: 'feature', id: TASK } as const;
      await expect(port(true).writer?.putComment(feature, '<p>x</p>')).rejects.toThrow(
        /for tasks only, not for features/,
      );
      await expect(port(true).writer?.ensureTag(feature, 'ECF')).rejects.toThrow(/tasks only/);
    });

    it('lets nothing but an id of Cloud ALM into an address', async () => {
      const writer = port(true).writer;
      await expect(writer?.putComment({ kind: 'task', id: 'x/../y' }, '<p>x</p>')).rejects.toThrow(
        'not a task id of Cloud ALM',
      );
      await expect(writer?.putComment(ref, '<p>x</p>', '../tasks')).rejects.toThrow(
        'not a comment id of Cloud ALM',
      );
    });
  });
});
