import { beforeEach, describe, expect, it } from 'vitest';
import {
  setGitProvider,
  setStepExecutor,
  setTemplateSource,
  setWorkItemPort,
} from '../../srv/ports.ts';
import { FakeWorkItems } from './fake-work-items.ts';
import { EXECUTOR_KEYS, FakeGit, installStandIn, MemoryTemplates, StandIn } from './stand-ins.ts';
import { as, backend } from './support.ts';

const port = new FakeWorkItems();
const templates = new MemoryTemplates();
const standIn = new StandIn();
setWorkItemPort(port);
setTemplateSource(templates);
setGitProvider(new FakeGit());
const { test, sql } = backend();
const { POST, GET } = test;

const TEMPLATES = '/odata/v4/template';
const rows = async (query: string) => (await sql(query)).rows;

let projectNumber = 0;
async function connectedProject(): Promise<string> {
  projectNumber += 1;
  const id = `00000000-0000-0000-0001-${String(projectNumber).padStart(12, '0')}`;
  port.projects.set(id, { id, name: `Project ${projectNumber}` });
  await POST('/odata/v4/admin/connectProject', { projectId: id }, as('administrator'));
  // Templates in which a pull request decides need a repository with a protected branch.
  await POST(
    `/odata/v4/admin/Projects('${id}')/connectRepository`,
    { repository: FakeGit.REPOSITORY },
    as('administrator'),
  );
  return id;
}

/** The answer of a request that is expected to be refused. */
async function refused(request: Promise<unknown>) {
  const error = (await request.then(
    () => undefined,
    (reason: unknown) => reason,
  )) as { response?: { status: number; data: { error: ErrorBody } } } | undefined;
  if (!error?.response) throw new Error('The request was not refused.');
  return { status: error.response.status, ...error.response.data.error };
}
interface ErrorBody {
  message: string;
  details?: { message: string; target?: string }[];
}

beforeEach(() => {
  standIn.reset();
  installStandIn(standIn);
  templates.clear();
  templates.putFixture('abap-feature');
  templates.putFixture('approval-only');
  templates.putFixture('broken');
});

describe('checking a template', () => {
  it('lists the templates the source has', async () => {
    const { data } = await GET(`${TEMPLATES}/available()`, as('process-owner'));
    expect(data.value).toEqual(['abap-feature', 'approval-only', 'broken']);
  });

  it('finds the process of the first milestone valid and says what people must be told', async () => {
    const { data } = await POST(
      `${TEMPLATES}/check`,
      { template: 'abap-feature' },
      as('process-owner'),
    );
    expect(data).toMatchObject({
      template: 'abap-feature',
      valid: true,
      problems: [],
      notices: [
        'Stage "system-check" writes code into the development system that no person has approved (step "system").',
      ],
    });
    expect(data.revision).toMatch(/^[0-9a-f]{64}$/);
  });

  it('lists every problem with its line', async () => {
    const { data } = await POST(`${TEMPLATES}/check`, { template: 'broken' }, as('process-owner'));
    expect(data.valid).toBe(false);
    expect(data.problems).toEqual([
      {
        line: 17,
        path: 'stages/0/steps/0/role',
        message: 'The file "roles/nobody.md" is missing next to the template.',
      },
      {
        line: 22,
        path: 'stages/0/route/end',
        message:
          '"review.approach" is never "customizing". Possible: "standard", "configuration", "extension", "development" and "not-feasible".',
      },
      {
        line: 24,
        path: 'stages/0/gate/onReject/returnTo',
        message: 'No stage is called "design".',
      },
    ]);
  });

  it('says what the installation cannot run (TPL-14)', async () => {
    setStepExecutor('agent:runner', undefined);
    standIn.refusals.set(
      'review',
      'No price is known for the model, so the cost limit cannot be kept.',
    );
    const { data } = await POST(
      `${TEMPLATES}/check`,
      { template: 'abap-feature' },
      as('process-owner'),
    );
    expect(data.problems.map((problem: { message: string }) => problem.message)).toEqual([
      'No price is known for the model, so the cost limit cannot be kept.',
      'Nothing is installed that runs agent steps in the runner, so step "draft" cannot run.',
      // The results of the steps come with what runs them.
      'Nothing is installed that runs agent steps in the runner, so step "generate" cannot run.',
      'Nothing is installed that runs agent steps in the runner, so step "code-review" cannot run.',
    ]);
  });

  it('refuses a template whose name is not that of its folder', async () => {
    const loaded = await templates.load('approval-only');
    templates.put('renamed', loaded?.text as string);
    const { data } = await POST(`${TEMPLATES}/check`, { template: 'renamed' }, as('process-owner'));
    expect(data.valid).toBe(false);
    expect(data.problems).toEqual([
      {
        line: 3,
        path: 'id',
        message:
          'The template is called "approval-only" but lies in the folder "renamed". Both must be the same.',
      },
    ]);
  });

  it('knows no template the source does not have', async () => {
    const answer = await refused(
      POST(`${TEMPLATES}/check`, { template: 'unknown' }, as('process-owner')),
    );
    expect(answer).toMatchObject({
      status: 404,
      message: 'There is no template called "unknown".',
    });
  });

  it('is for process owners', async () => {
    for (const user of ['viewer', 'contributor', 'approver', 'administrator', 'auditor']) {
      const answer = await refused(POST(`${TEMPLATES}/check`, { template: 'broken' }, as(user)));
      expect(answer.status, user).toBe(403);
    }
  });
});

describe('activating a template', () => {
  it('stores the version with its files, puts it in use, and records who did it', async () => {
    const project = await connectedProject();
    const { data } = await POST(
      `${TEMPLATES}/activate`,
      { project, template: 'abap-feature' },
      as('process-owner'),
    );
    expect(data).toMatchObject({
      project_ID: project,
      template: 'abap-feature',
      object: 'requirement',
      active: true,
      activatedBy: 'process-owner',
    });

    const [revision] = await rows(
      `SELECT * FROM ecf_TemplateRevisions WHERE ID = '${data.revision_ID}'`,
    );
    expect(revision).toMatchObject({
      template: 'abap-feature',
      name: 'ABAP feature process',
      source: 'test',
      location: 'memory:abap-feature',
      schemaversion: 'ecf/template/v1',
      loadedby: 'process-owner',
    });
    expect(JSON.parse(revision.parsed).stages).toHaveLength(7);
    expect(JSON.parse(revision.notices)).toHaveLength(1);
    const files = await rows(
      `SELECT path FROM ecf_TemplateFiles WHERE revision_ID = '${data.revision_ID}' ORDER BY path`,
    );
    expect(files.map((file) => file.path)).toEqual([
      'criteria/requirement.md',
      'roles/architect.md',
      'roles/developer.md',
      'roles/requirement-reviewer.md',
      'roles/reviewer.md',
    ]);

    const [audit] = await rows(
      `SELECT actorId, details FROM ecf_AuditEvents
        WHERE action = 'template.activated' AND subjectId = '${project}'`,
    );
    expect(audit.actorid).toBe('process-owner');
    expect(JSON.parse(audit.details)).toMatchObject({
      template: 'abap-feature',
      revision: revision.revision,
      object: 'requirement',
      replaces: null,
      // D34 is on record with the activation.
      notices: [expect.stringContaining('no person has approved')],
    });
  });

  it('shows the versions without their inner form', async () => {
    const { data } = await GET(`${TEMPLATES}/Revisions`, as('process-owner'));
    expect(data.value.length).toBeGreaterThan(0);
    expect(data.value[0].content).toContain('schema: ecf/template/v1');
    expect(data.value[0].parsed).toBeUndefined();
  });

  it('refuses a template with problems and names them', async () => {
    const project = await connectedProject();
    const answer = await refused(
      POST(`${TEMPLATES}/activate`, { project, template: 'broken' }, as('process-owner')),
    );
    expect(answer.status).toBe(400);
    expect(answer.message).toBe('The template has 3 problems and was not activated.');
    expect(answer.details).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          message: 'Line 24: No stage is called "design".',
          target: 'stages/0/gate/onReject/returnTo',
        }),
      ]),
    );
    expect(
      await rows(`SELECT ID FROM ecf_TemplateActivations WHERE project_ID = '${project}'`),
    ).toEqual([]);
  });

  it('refuses a template nothing can run (TPL-14)', async () => {
    const project = await connectedProject();
    for (const key of EXECUTOR_KEYS) setStepExecutor(key, undefined);
    const answer = await refused(
      POST(`${TEMPLATES}/activate`, { project, template: 'abap-feature' }, as('process-owner')),
    );
    expect(answer.status).toBe(400);
    // A template without steps needs nothing installed.
    const { data } = await POST(
      `${TEMPLATES}/activate`,
      { project, template: 'approval-only' },
      as('process-owner'),
    );
    expect(data.active).toBe(true);
  });

  it('needs a connected project and a template that exists', async () => {
    const project = await connectedProject();
    expect(
      await refused(
        POST(`${TEMPLATES}/activate`, { project, template: 'unknown' }, as('process-owner')),
      ),
    ).toMatchObject({ status: 404 });
    expect(
      await refused(
        POST(
          `${TEMPLATES}/activate`,
          { project: '00000000-0000-0000-0001-999999999999', template: 'approval-only' },
          as('process-owner'),
        ),
      ),
    ).toMatchObject({ status: 404, message: 'This project is not connected.' });
  });

  it('is for process owners, not for administrators', async () => {
    const project = await connectedProject();
    const answer = await refused(
      POST(`${TEMPLATES}/activate`, { project, template: 'approval-only' }, as('administrator')),
    );
    expect(answer.status).toBe(403);
  });

  it('refuses the version that is already active', async () => {
    const project = await connectedProject();
    const body = { project, template: 'approval-only' };
    await POST(`${TEMPLATES}/activate`, body, as('process-owner'));
    expect(await refused(POST(`${TEMPLATES}/activate`, body, as('process-owner')))).toMatchObject({
      status: 409,
      message: 'This version of the template is already active.',
    });
  });

  it('refuses a second template for the same kind of work item (TPL-03)', async () => {
    const project = await connectedProject();
    await POST(
      `${TEMPLATES}/activate`,
      { project, template: 'approval-only' },
      as('process-owner'),
    );
    const answer = await refused(
      POST(`${TEMPLATES}/activate`, { project, template: 'abap-feature' }, as('process-owner')),
    );
    expect(answer).toMatchObject({
      status: 409,
      message:
        'The template "approval-only" is active for the requirements of this project. Deactivate it first: two templates must not match the same work item.',
    });
    // Another project is another matter.
    const other = await connectedProject();
    const { data } = await POST(
      `${TEMPLATES}/activate`,
      { project: other, template: 'abap-feature' },
      as('process-owner'),
    );
    expect(data.active).toBe(true);
  });

  it('lets the database refuse it too, should two activations slip past each other', async () => {
    const project = await connectedProject();
    const { data } = await POST(
      `${TEMPLATES}/activate`,
      { project, template: 'approval-only' },
      as('process-owner'),
    );
    await expect(
      sql(`INSERT INTO ecf_TemplateActivations
             (ID, project_ID, revision_ID, template, object, active, activatedAt, activatedBy, activeKey)
           VALUES ('${crypto.randomUUID()}', '${project}', '${data.revision_ID}', 'another',
                   'requirement', true, now(), 'test', '${project}:requirement')`),
    ).rejects.toThrow(/onetemplateperobject/i);
  });

  it('replaces the active version by a newer one of the same template (TPL-02)', async () => {
    const project = await connectedProject();
    const body = { project, template: 'approval-only' };
    const first = (await POST(`${TEMPLATES}/activate`, body, as('process-owner'))).data;
    templates.putFixture('approval-only', (text) =>
      text.replace('timeLimit: 14d', 'timeLimit: 7d'),
    );
    const second = (await POST(`${TEMPLATES}/activate`, body, as('process-owner'))).data;

    expect(second.revision_ID).not.toBe(first.revision_ID);
    const activations = await rows(
      `SELECT ID, active, activeKey, deactivatedBy FROM ecf_TemplateActivations
        WHERE project_ID = '${project}' ORDER BY activatedAt`,
    );
    expect(activations).toEqual([
      { id: first.ID, active: false, activekey: null, deactivatedby: 'process-owner' },
      { id: second.ID, active: true, activekey: `${project}:requirement`, deactivatedby: null },
    ]);
    const [audit] = await rows(
      `SELECT details FROM ecf_AuditEvents
        WHERE action = 'template.activated' AND subjectId = '${project}' ORDER BY sequence DESC`,
    );
    expect(JSON.parse(audit.details).replaces).toBe(first.revision_ID);

    // Going back to the first content finds its version again and stores no third one.
    templates.putFixture('approval-only');
    const third = (await POST(`${TEMPLATES}/activate`, body, as('process-owner'))).data;
    expect(third.revision_ID).toBe(first.revision_ID);
  });

  it('gives a changed file of a template a version of its own', async () => {
    templates.putFixture('abap-feature');
    const before = (
      await POST(`${TEMPLATES}/check`, { template: 'abap-feature' }, as('process-owner'))
    ).data.revision;
    const loaded = await templates.load('abap-feature');
    templates.put('abap-feature', loaded?.text as string, {
      'criteria/requirement.md': 'criteria',
      'roles/architect.md': 'architect',
      'roles/developer.md': 'developer',
      'roles/requirement-reviewer.md': 'A reviewer who is stricter now.',
      'roles/reviewer.md': 'reviewer',
    });
    const after = (
      await POST(`${TEMPLATES}/check`, { template: 'abap-feature' }, as('process-owner'))
    ).data.revision;
    expect(after).not.toBe(before);
  });
});

describe('deactivating a template', () => {
  it('takes it out of use once, and records who did it', async () => {
    const project = await connectedProject();
    const { data } = await POST(
      `${TEMPLATES}/activate`,
      { project, template: 'approval-only' },
      as('process-owner'),
    );
    const path = `${TEMPLATES}/Activations(${data.ID})/deactivate`;
    const ended = (await POST(path, {}, as('process-owner'))).data;
    expect(ended).toMatchObject({ active: false, deactivatedBy: 'process-owner' });
    expect(await refused(POST(path, {}, as('process-owner')))).toMatchObject({ status: 409 });

    const audits = await rows(
      `SELECT action FROM ecf_AuditEvents WHERE subjectId = '${project}' ORDER BY sequence`,
    );
    expect(audits.map((audit) => audit.action)).toEqual([
      'project.connected',
      'project.repository-connected',
      'template.activated',
      'template.deactivated',
    ]);
    // The place is free for another template.
    const next = await POST(
      `${TEMPLATES}/activate`,
      { project, template: 'abap-feature' },
      as('process-owner'),
    );
    expect(next.data.active).toBe(true);
  });
});
