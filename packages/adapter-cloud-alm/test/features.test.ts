import { MockAgent } from 'undici';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CloudAlmWorkItems, createCloudAlmClients } from '../src/index.ts';

const API = 'https://acme.eu10.alm.cloud.sap';
const PROJECT = '11111111-1111-4111-8111-111111111111';
const TASK = '22222222-2222-4222-8222-222222222222';
const FEATURE = '66666666-6666-4666-8666-666666666666';
const OTHER = '77777777-7777-4777-8777-777777777777';
const TASKS = '/api/calm-tasks/v1';
const FEATURES = '/api/calm-features/v1';
const task = { kind: 'task', id: TASK } as const;

const featureRecord = (change: Record<string, unknown> = {}) => ({
  uuid: FEATURE,
  displayId: '6-35',
  title: 'Shipping costs',
  projectId: PROJECT,
  statusCode: 'CREATED',
  ...change,
});

describe('Cloud ALM, the feature of a requirement', () => {
  let agent: MockAgent;
  let sent: { method: string; path: string; body: unknown }[];

  const port = (write = true) =>
    new CloudAlmWorkItems(
      createCloudAlmClients(
        { tenant: 'acme', region: 'eu10', clientId: 'id', clientSecret: 'secret' },
        { dispatcher: agent, create: write, update: write },
      ),
    );

  /** Answers a request to a path that starts as given once, and notes what was sent. */
  const answer = (method: string, start: string, status: number, body: unknown) =>
    agent
      .get(API)
      .intercept({ path: (path) => path.startsWith(start), method })
      .reply(
        status,
        (request) => {
          sent.push({
            method,
            path: decodeURIComponent(String(request.path)),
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
    await agent.close();
  });

  it('reads the features linked to a task, each with its status', async () => {
    answer('GET', `${TASKS}/tasks/${TASK}/featureAssignments`, 200, [
      { id: 'a1', taskId: TASK, featureId: FEATURE },
      { id: 'a2', taskId: TASK, featureId: OTHER },
    ]);
    answer('GET', `${FEATURES}/Features/${FEATURE}`, 200, featureRecord());
    answer('GET', `${FEATURES}/Features/${OTHER}`, 200, {
      ...featureRecord({ uuid: OTHER, displayId: '6-36', statusCode: 'IN_TESTING' }),
    });
    expect(await port().featuresOf(task)).toEqual([
      { id: FEATURE, displayId: '6-35', title: 'Shipping costs', status: 'CREATED' },
      { id: OTHER, displayId: '6-36', title: 'Shipping costs', status: 'IN_TESTING' },
    ]);
    expect(await port().featuresOf({ kind: 'feature', id: FEATURE })).toEqual([]);
  });

  it('leaves out a linked feature Cloud ALM does not have or show, and fails for any other error', async () => {
    const GONE = '88888888-8888-4888-8888-888888888888';
    const linked = (...features: string[]) =>
      answer(
        'GET',
        `${TASKS}/tasks/${TASK}/featureAssignments`,
        200,
        features.map((featureId, index) => ({ id: `a${index}`, taskId: TASK, featureId })),
      );
    linked(FEATURE, GONE, OTHER);
    answer('GET', `${FEATURES}/Features/${FEATURE}`, 403, {});
    answer('GET', `${FEATURES}/Features/${GONE}`, 404, {});
    answer('GET', `${FEATURES}/Features/${OTHER}`, 200, featureRecord({ uuid: OTHER }));
    expect((await port().featuresOf(task)).map((feature) => feature.id)).toEqual([OTHER]);
    // A feature that could not be read is not a feature that is not there.
    linked(FEATURE);
    answer('GET', `${FEATURES}/Features/${FEATURE}`, 400, { error: { message: 'Bad request.' } });
    await expect(port().featuresOf(task)).rejects.toMatchObject({ status: 400 });
  });

  it('adds the id of a run to a feature once, as an external reference (VIS-03)', async () => {
    const list = `${FEATURES}/ExternalReferences`;
    answer('GET', list, 200, { value: [] });
    answer('POST', `${FEATURES}/Features/${FEATURE}/toExternalReferences`, 201, {});
    await port().writer?.ensureReference(FEATURE, 'ecf:run:1');
    expect(sent[0]?.path).toContain(`parent_uuid eq ${FEATURE} and id eq 'ecf:run:1'`);
    expect(sent[1]?.body).toEqual({ id: 'ecf:run:1', name: 'Enterprise Cloud Factory' });
    answer('GET', list, 200, { value: [{ id: 'ecf:run:1' }] });
    await port().writer?.ensureReference(FEATURE, 'ecf:run:1');
    expect(sent.map((request) => request.method)).toEqual(['GET', 'POST', 'GET']);
  });

  it('knows a work item that was withdrawn (RUN-14)', () => {
    const { withdrawn } = port();
    expect(withdrawn('task', { obsolete: true })).toContain('obsolete');
    expect(withdrawn('task', { status: 'CIPREQUNO' })).toContain('Not Relevant');
    expect(withdrawn('task', { status: 'CIPREQUOPEN', subStatus: 'NOT_PLANNED' })).toBeDefined();
    expect(withdrawn('feature', { status: 'NOT_PLANNED' })).toContain('Not Planned');
    expect(withdrawn('task', { status: 'CIPREQUINP', obsolete: false })).toBeUndefined();
  });

  it('reads a feature with the text of its description, and says what it does not read', async () => {
    answer(
      'GET',
      `${FEATURES}/Features/${FEATURE}`,
      200,
      featureRecord({
        modifiedAt: '2026-10-31T13:12:36Z',
        type: 'CALMFEAT',
        description: '<p>Shipping costs by <strong>weight</strong>.</p><img src="x.png">',
      }),
    );
    const detail = await port(false).readDetail({ kind: 'feature', id: FEATURE });
    expect(detail).toMatchObject({
      item: { kind: 'feature', id: FEATURE, displayId: '6-35', projectId: PROJECT },
      title: 'Shipping costs',
      description: 'Shipping costs by weight.',
      images: 1,
      documents: [],
      related: [],
      links: [],
    });
    // What is linked to a feature is not read yet: an agent is told, and does not take it for none.
    expect(detail?.notRead).toEqual([
      'what is linked to the feature',
      '1 image in the description: the interface of Cloud ALM does not return images',
    ]);
    expect(sent.map((request) => request.path)).toEqual([`${FEATURES}/Features/${FEATURE}`]);
  });

  it('cuts a long description of a feature, and says by how much', async () => {
    answer(
      'GET',
      `${FEATURES}/Features/${FEATURE}`,
      200,
      featureRecord({
        modifiedAt: '2026-10-31T13:12:36Z',
        type: 'CALMFEAT',
        description: `<p>${'a'.repeat(30_500)}</p>`,
      }),
    );
    const detail = await port(false).readDetail({ kind: 'feature', id: FEATURE });
    expect(detail?.description).toHaveLength(30_000);
    expect(detail?.notRead).toEqual([
      'what is linked to the feature',
      'the last 500 characters of the description',
    ]);
  });

  it('returns nothing for a feature Cloud ALM does not have or show, and asks for no id that is none', async () => {
    answer('GET', `${FEATURES}/Features/${FEATURE}`, 404, {});
    expect(await port(false).readDetail({ kind: 'feature', id: FEATURE })).toBeUndefined();
    answer('GET', `${FEATURES}/Features/${FEATURE}`, 403, {});
    expect(await port(false).readDetail({ kind: 'feature', id: FEATURE })).toBeUndefined();
    expect(await port(false).readDetail({ kind: 'feature', id: '../Projects' })).toBeUndefined();
    expect(sent).toHaveLength(2);
    // Another error is not "no such feature".
    answer('GET', `${FEATURES}/Features/${FEATURE}`, 400, { error: { message: 'Bad request.' } });
    await expect(port(false).readDetail({ kind: 'feature', id: FEATURE })).rejects.toMatchObject({
      status: 400,
    });
  });

  it('finds the feature ECF created by the marker it gave it, or nothing', async () => {
    answer('GET', `${FEATURES}/ExternalReferences`, 200, {
      value: [
        { id: `ecf:requirement:${TASK}`, parent_uuid: FEATURE, name: 'Enterprise Cloud Factory' },
      ],
    });
    answer('GET', `${FEATURES}/Features/${FEATURE}`, 200, featureRecord());
    expect((await port().featureMarked(`ecf:requirement:${TASK}`))?.displayId).toBe('6-35');
    expect(sent[0]?.path).toContain(`$filter=id eq 'ecf:requirement:${TASK}'`);

    answer('GET', `${FEATURES}/ExternalReferences`, 200, { value: [] });
    expect(await port().featureMarked("it's")).toBeUndefined();
    expect(sent.at(-1)?.path).toContain("$filter=id eq 'it''s'");
  });

  it('reads the transport requests of a feature: those assigned and those added by hand, each once', async () => {
    answer('GET', `${FEATURES}/Transports`, 200, {
      value: [
        { id: 'A4HK900187', parent_uuid: FEATURE },
        { id: 'a4hk900190', parent_uuid: FEATURE },
      ],
    });
    answer('GET', `${FEATURES}/TransportReferences`, 200, {
      value: [
        { uuid: OTHER, id: 'A4HK900187', parent_uuid: FEATURE },
        { uuid: TASK, id: ' A4HK900201 ', parent_uuid: FEATURE },
        // What is no number of a request is left out.
        { uuid: PROJECT, id: 'see the ticket', parent_uuid: FEATURE },
      ],
    });
    expect(await port().transportsOf({ kind: 'feature', id: FEATURE })).toEqual([
      { id: 'A4HK900187', origin: 'assigned' },
      { id: 'A4HK900190', origin: 'assigned' },
      { id: 'A4HK900201', origin: 'reference' },
    ]);
    expect(sent.map((call) => call.path).filter((path) => path.includes('Transport'))).toEqual([
      expect.stringContaining(`Transports?$filter=parent_uuid eq '${FEATURE}'`),
      expect.stringContaining(`TransportReferences?$filter=parent_uuid eq '${FEATURE}'`),
    ]);
    // A requirement has none, and what is no id is not sent anywhere.
    const before = sent.length;
    expect(await port().transportsOf({ kind: 'task', id: TASK })).toEqual([]);
    expect(await port().transportsOf({ kind: 'feature', id: "x' or 1 eq 1" })).toEqual([]);
    expect(sent).toHaveLength(before);
  });

  it('reads the tasks a feature is linked to, each with its type', async () => {
    answer('GET', `${FEATURES}/TaskAssignments`, 200, {
      value: [
        { uuid: TASK, parent_uuid: FEATURE, title: 'Shipping costs', type: 'CALMREQU' },
        { uuid: OTHER, parent_uuid: FEATURE, title: 'A user story', type: 'CALMUS' },
        { uuid: 'no id', parent_uuid: FEATURE, title: 'x', type: 'CALMREQU' },
      ],
    });
    expect(await port().tasksOf({ kind: 'feature', id: FEATURE })).toEqual([
      { ref: { kind: 'task', id: TASK }, type: 'CALMREQU' },
      { ref: { kind: 'task', id: OTHER }, type: 'CALMUS' },
    ]);
    expect(sent.at(-1)?.path).toContain(`TaskAssignments?$filter=parent_uuid eq '${FEATURE}'`);
    expect(await port().tasksOf({ kind: 'task', id: TASK })).toEqual([]);
  });

  it('refuses a part of a list it reads in one request, instead of taking it for the whole', async () => {
    // Cloud ALM says with a link that more follows; in the two forms it writes one.
    const next = `${FEATURES}/Transports?$skiptoken=1000`;
    answer('GET', `${FEATURES}/Transports`, 200, {
      value: [{ id: 'A4HK900187', parent_uuid: FEATURE }],
      '@nextLink': next,
    });
    await expect(port().transportsOf({ kind: 'feature', id: FEATURE })).rejects.toThrow(
      'only a part of the transports of a feature',
    );
    answer('GET', `${FEATURES}/TaskAssignments`, 200, { value: [], '@odata.nextLink': next });
    await expect(port().tasksOf({ kind: 'feature', id: FEATURE })).rejects.toThrow(
      'only a part of the tasks of a feature',
    );
    answer('GET', `${FEATURES}/ExternalReferences`, 200, { value: [], '@nextLink': next });
    await expect(port().featureMarked(`ecf:requirement:${TASK}`)).rejects.toThrow(
      'only a part of a list of external references',
    );
    // A link would be added a second time when the part read does not hold it.
    answer('GET', `${FEATURES}/URLReferences`, 200, { value: [], '@nextLink': next });
    await expect(
      port().writer?.ensureLink(
        { kind: 'feature', id: FEATURE },
        { name: 'Run', url: 'https://ecf.example.com/run' },
      ),
    ).rejects.toThrow('only a part of the links of a feature');
    expect(sent.filter((request) => request.method === 'POST')).toEqual([]);
  });

  it('does not take transports it could not read for none', async () => {
    answer('GET', `${FEATURES}/Transports`, 200, { value: [] });
    answer('GET', `${FEATURES}/TransportReferences`, 503, { error: { message: 'down' } });
    await expect(port().transportsOf({ kind: 'feature', id: FEATURE })).rejects.toThrow();
  });

  it('creates a feature with what the requirement has, its marker and its links', async () => {
    answer('POST', `${FEATURES}/Features`, 201, featureRecord());
    const created = await port().writer?.createFeature({
      projectId: PROJECT,
      title: 'Shipping costs',
      description: '<p>What the design proposes.</p>',
      priority: 20,
      release: null,
      scope: OTHER,
      marker: `ecf:requirement:${TASK}`,
      links: [{ name: 'Design, pull request 11', url: 'https://git.example.com/pull/11' }],
    });
    expect(created).toEqual({
      id: FEATURE,
      displayId: '6-35',
      title: 'Shipping costs',
      status: 'CREATED',
    });
    // Status and responsible are left to Cloud ALM; a field the requirement lacks is not sent.
    expect(sent[0]?.body).toEqual({
      title: 'Shipping costs',
      projectId: PROJECT,
      description: '<p>What the design proposes.</p>',
      priorityCode: 20,
      scopeId: OTHER,
      toExternalReferences: [{ id: `ecf:requirement:${TASK}`, name: 'Enterprise Cloud Factory' }],
      toURLReferences: [
        { name: 'Design, pull request 11', url: 'https://git.example.com/pull/11' },
      ],
    });
  });

  it('links a feature to a task once: Cloud ALM refuses the second time', async () => {
    answer('GET', `${TASKS}/tasks/${TASK}/featureAssignments`, 200, []);
    answer('POST', `${TASKS}/tasks/${TASK}/featureAssignments`, 201, { id: 'a1' });
    answer('GET', `${TASKS}/tasks/${TASK}/featureAssignments`, 200, [
      { id: 'a1', taskId: TASK, featureId: FEATURE },
    ]);
    const writer = port().writer;
    await writer?.assignFeature(task, FEATURE);
    await writer?.assignFeature(task, FEATURE);
    expect(sent.filter((request) => request.method === 'POST')).toEqual([
      {
        method: 'POST',
        path: `${TASKS}/tasks/${TASK}/featureAssignments`,
        body: { featureId: FEATURE },
      },
    ]);
  });

  it('sets a feature to in implementation from a status before it, and leaves a later one', async () => {
    answer('GET', `${FEATURES}/Features/${FEATURE}`, 200, featureRecord());
    answer('PATCH', `${FEATURES}/Features/${FEATURE}`, 200, featureRecord());
    expect(await port().writer?.startImplementation(FEATURE)).toBe('set');
    expect(sent.at(-1)?.body).toEqual({ statusCode: 'IN_REALIZATION' });

    for (const statusCode of ['IN_REALIZATION', 'IN_TESTING', 'CONFIRMED']) {
      answer('GET', `${FEATURES}/Features/${FEATURE}`, 200, featureRecord({ statusCode }));
      expect(await port().writer?.startImplementation(FEATURE), statusCode).toBe('already');
    }
    expect(sent.filter((request) => request.method === 'PATCH')).toHaveLength(1);
  });

  it('passes on when Cloud ALM does not let the feature change its status', async () => {
    answer(
      'GET',
      `${FEATURES}/Features/${FEATURE}`,
      200,
      featureRecord({ statusCode: 'NOT_PLANNED' }),
    );
    answer('PATCH', `${FEATURES}/Features/${FEATURE}`, 400, {
      error: { code: '400', message: 'Feature status transition is not allowed.' },
    });
    const outcome = await port().writer?.startImplementation(FEATURE);
    expect(outcome).toMatchObject({ refused: expect.stringContaining('not allowed') });
  });

  it('does not take a change of status it may not make for one Cloud ALM does not allow', async () => {
    answer('GET', `${FEATURES}/Features/${FEATURE}`, 200, featureRecord());
    answer('PATCH', `${FEATURES}/Features/${FEATURE}`, 403, {
      error: { code: '403', message: 'Forbidden' },
    });
    // The connection lacks a right: that is a fault of the installation, and not an answer.
    await expect(port().writer?.startImplementation(FEATURE)).rejects.toMatchObject({
      status: 403,
    });
  });

  it('adds a link to a feature once', async () => {
    const link = { name: 'Code, pull request 12', url: 'https://git.example.com/pull/12' };
    answer('GET', `${FEATURES}/URLReferences`, 200, { value: [] });
    answer('POST', `${FEATURES}/Features/${FEATURE}/toURLReferences`, 201, { uuid: 'u1' });
    answer('GET', `${FEATURES}/URLReferences`, 200, { value: [{ url: link.url }] });
    const writer = port().writer;
    await writer?.ensureLink({ kind: 'feature', id: FEATURE }, link);
    await writer?.ensureLink({ kind: 'feature', id: FEATURE }, link);
    expect(sent.filter((request) => request.method === 'POST')).toEqual([
      { method: 'POST', path: `${FEATURES}/Features/${FEATURE}/toURLReferences`, body: link },
    ]);
    expect(sent[0]?.path).toContain(`$filter=parent_uuid eq '${FEATURE}'`);
  });

  it('lets nothing but an id of Cloud ALM into an address', async () => {
    const writer = port().writer;
    await expect(writer?.assignFeature(task, '../x')).rejects.toThrow('not a feature id');
    await expect(writer?.startImplementation('x')).rejects.toThrow('not a feature id');
    await expect(
      writer?.ensureLink({ kind: 'feature', id: 'x' }, { name: 'n', url: 'https://x' }),
    ).rejects.toThrow('not a feature id');
  });
});
