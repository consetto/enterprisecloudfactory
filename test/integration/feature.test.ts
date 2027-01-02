import type { WorkItem } from '@ecf/core';
import { beforeEach, describe, expect, it } from 'vitest';
import { setStepExecutor, setTemplateSource, setWorkItemPort } from '../../srv/ports.ts';
import { readWorkItems } from '../../srv/reading/reader.ts';
import { handleTransitions } from '../../srv/runs/transitions.ts';
import {
  FeatureExecutor,
  featureMarker,
  linkToFeatureOfRun,
  startImplementationOfRun,
} from '../../srv/workitems/feature.ts';
import { linkRuns } from '../../srv/workitems/run-links.ts';
import { FakeWorkItems } from './fake-work-items.ts';
import { MemoryTemplates, readProjects, StandIn, until } from './stand-ins.ts';
import { as, backend } from './support.ts';

// A design stage carried out by a stand-in, the feature, then a gate at which the run waits.
const TEMPLATE = `schema: ecf/template/v1
id: with-feature
name: Design, then the feature
start:
  workItem: requirement
  when: { field: tags, becomes: ecf-with-feature }
stages:
  - id: design
    steps:
      - id: draft
        type: agent
        mode: review
        runs: backend
        role: roles/architect.md
        result: requirement-review
        limits: { time: 10m, cost: 1.00 }
  - id: feature
    steps:
      - id: create-feature
        type: cloud-alm
        action: create-feature
  - id: wait
    gate:
      approval: { channel: cloud-alm, field: approvalState, approved: APPROVED }
`;

const port = new FakeWorkItems();
const templates = new MemoryTemplates();
const design = new StandIn();
setWorkItemPort(port);
setTemplateSource(templates);
const { test, sql } = backend();
const { POST, GET } = test;
const ADMIN = '/odata/v4/admin';
const RUNS = '/odata/v4/run';
const rows = async (query: string) => (await sql(query)).rows;

interface Run {
  ID: string;
  status: string;
  stage: string;
}

const runOf = (item: WorkItem, status: string, stage?: string) =>
  until(
    async () => {
      const { data } = await GET(`${RUNS}/Runs?$filter=workItem eq '${item.id}'`, as('viewer'));
      const [found] = data.value as Run[];
      return found?.status === status && (stage === undefined || found.stage === stage) && found;
    },
    `a run of ${item.displayId} that is ${status}${stage ? ` in ${stage}` : ''}`,
  );
const reasonOf = async (id: string) =>
  (
    await rows(
      `SELECT reason FROM ecf_StepExecutions WHERE run_ID = '${id}' AND state = 'failed' ORDER BY dispatchedAt DESC`,
    )
  )[0]?.reason as string | undefined;
const featureRow = async (id: string) =>
  (await rows(`SELECT * FROM ecf_RunFeatures WHERE run_ID = '${id}'`))[0];

/** A feature a person created in the work item system, linked to tasks. */
function personsFeature(number: number, tasks: string[]) {
  const id = `00000000-0000-4000-9100-${String(number).padStart(12, '0')}`;
  port.features.set(id, {
    id,
    displayId: `6-${100 + number}`,
    title: `A feature of a person ${number}`,
    status: 'CREATED',
    tasks,
    marker: null,
    links: [],
  });
  return id;
}

let counter = 0;
/** A project with the template, and a requirement whose run is started by its tag. */
async function requirement(before: (item: WorkItem) => void = () => {}) {
  counter += 1;
  const projectId = `00000000-0000-0000-0011-${String(counter).padStart(12, '0')}`;
  port.projects.set(projectId, { id: projectId, name: `Project ${counter}` });
  await POST(`${ADMIN}/connectProject`, { projectId }, as('system-admin'));
  templates.put('with-feature', TEMPLATE, { 'roles/architect.md': 'You design.' });
  const item: WorkItem = {
    kind: 'task',
    id: `${projectId.slice(0, 24)}${String(counter).padStart(4, '0')}${projectId.slice(28)}`,
    projectId,
    type: 'CALMREQU',
    displayId: `11-${counter}`,
    changedAt: `2026-12-08T10:00:${String(counter % 60).padStart(2, '0')}.000000Z`,
    fields: {
      title: 'Shipping costs of an order',
      status: 'CIPREQUINP',
      approvalState: null,
      priority: 20,
      release: '99999999-9999-4999-8999-999999999999',
      scope: null,
      tags: [],
    },
  };
  port.put(item);
  before(item);
  await readProjects(port, projectId);
  await POST(
    '/odata/v4/template/activate',
    { project: projectId, template: 'with-feature' },
    as('process-admin'),
  );
  port.put({
    ...item,
    fields: { ...item.fields, tags: ['ecf-with-feature'] },
    changedAt: `2026-12-08T11:00:${String(counter % 60).padStart(2, '0')}.000000Z`,
  });
  await readProjects(port, projectId);
  await handleTransitions(port);
  return item;
}

beforeEach(() => {
  port.features.clear();
  port.written = [];
  port.statusRefusal = undefined;
  design.reset();
  // The design stage leaves what the design step of ECF leaves: its record and its pull request.
  design.answers.set('draft', async (request) => {
    const content = JSON.stringify({
      design: { summary: 'A new class calculates the shipping costs <b>from the total</b>.' },
      path: `docs/design/${request.run.workItem.displayId}.md`,
      pullRequest: 11,
      repository: 'example/orders',
    }).replaceAll("'", "''");
    await sql(
      `INSERT INTO ecf_Artifacts (ID, run_ID, stage, round, step, kind, content, hash, aiGenerated, createdAt) VALUES (gen_random_uuid(), '${request.run.id}', 'design', 1, 'draft', 'design', '${content}', 'x', true, now())`,
    );
    await sql(
      `INSERT INTO ecf_RunPullRequestsPast (ID, run_ID, repository, number, branch, url, stage, commit, attachedAt, attachedBy, retiredAt) VALUES (gen_random_uuid(), '${request.run.id}', 'example/orders', 11, 'ecf/x-design', 'https://git.example.com/example/orders/pull/11', 'design', '${'a'.repeat(40)}', now(), 'run-engine', now())`,
    );
    return { outcome: 'succeeded', outputs: { verdict: 'ready', approach: 'development' } };
  });
  templates.clear();
  setTemplateSource(templates);
  setWorkItemPort(port);
  setStepExecutor('agent:backend', design);
  setStepExecutor('cloud-alm', new FeatureExecutor({ publicUrl: 'https://ecf.example.com' }));
});

describe('the feature of a run in Cloud ALM', () => {
  it('is created from the approved design when the requirement has none, and linked to it', async () => {
    const item = await requirement();
    const run = await runOf(item, 'awaiting-decision', 'wait');
    expect(port.features.size).toBe(1);
    const [feature] = [...port.features.values()];
    expect(feature).toMatchObject({
      displayId: '6-1',
      title: 'Shipping costs of an order',
      tasks: [item.id],
      marker: featureMarker(item.id),
    });
    // What the requirement has is taken over; status and responsible are Cloud ALM's.
    expect(feature?.created).toMatchObject({
      projectId: item.projectId,
      priority: 20,
      release: '99999999-9999-4999-8999-999999999999',
      scope: null,
    });
    // The words of the agent are text in the description, never markup.
    expect(feature?.created?.description).toBe(
      `<p>A new class calculates the shipping costs &lt;b&gt;from the total&lt;/b&gt;.</p><p>This summary was written by an AI agent. People approved the design it is taken from.</p><p>The technical design is the file docs/design/${item.displayId}.md of the repository example/orders, approved with its pull request 11.</p><p>Created by Enterprise Cloud Factory for the requirement ${item.displayId}, run ${run.ID}.</p>`,
    );
    expect(feature?.links).toEqual([
      {
        name: 'Design, pull request 11',
        url: 'https://git.example.com/example/orders/pull/11',
      },
      { name: 'Run in Enterprise Cloud Factory', url: `https://ecf.example.com/runs/${run.ID}` },
    ]);

    expect(await featureRow(run.ID)).toMatchObject({
      feature: feature?.id,
      displayid: '6-1',
      origin: 'created',
      setby: 'run-engine',
    });
    const [step] = await rows(
      `SELECT outputs, summary FROM ecf_StepExecutions WHERE run_ID = '${run.ID}' AND step = 'create-feature'`,
    );
    expect(JSON.parse(step?.outputs as string)).toEqual({ feature: '6-1', featureId: feature?.id });
    expect(step?.summary).toBe(`Feature 6-1 created in Cloud ALM and linked to ${item.displayId}.`);
    const audit = await rows(
      `SELECT action FROM ecf_AuditEvents WHERE subjectId = '${run.ID}' AND action LIKE 'run.feature%'`,
    );
    expect(audit.map((row) => row.action)).toEqual(['run.feature-created']);
  });

  it('carries the link to the run and its id, as its requirement carries the link, each once', async () => {
    let linked = '';
    const item = await requirement((created) => {
      linked = personsFeature(77, [created.id]);
    });
    const run = await runOf(item, 'awaiting-decision', 'wait');
    const url = `https://ecf.example.com/runs/${run.ID}`;
    // One that Cloud ALM refuses is left alone for a while and tried again.
    port.writeFailure = new Error('Cloud ALM is busy.');
    await linkRuns('https://ecf.example.com');
    await linkRuns('https://ecf.example.com', Date.now() + 60 * 60_000);
    expect(await linkRuns('https://ecf.example.com', Date.now() + 2 * 60 * 60_000)).toBe(0);
    expect(port.links.get(item.id)).toEqual([{ name: 'ECF run', url }]);
    expect(port.links.get(linked)?.filter((link) => link.url === url)).toHaveLength(1);
    expect(port.references.get(linked)).toEqual([`ecf:run:${run.ID}`]);
  });

  it('is the one a person linked to the requirement, when there is exactly one', async () => {
    let linked = '';
    const item = await requirement((created) => {
      linked = personsFeature(1, [created.id]);
    });
    const run = await runOf(item, 'awaiting-decision', 'wait');
    expect(port.features.size).toBe(1);
    expect(port.written.filter((entry) => entry.what.startsWith('feature'))).toEqual([]);
    expect(await featureRow(run.ID)).toMatchObject({ feature: linked, origin: 'taken' });
    const [step] = await rows(
      `SELECT summary FROM ecf_StepExecutions WHERE run_ID = '${run.ID}' AND step = 'create-feature'`,
    );
    expect(step?.summary).toBe(
      'The run works for the feature 6-101, which was linked to the requirement.',
    );
  });

  it('is the one an earlier run created for the requirement, also when the link was lost', async () => {
    let own = '';
    const item = await requirement((created) => {
      own = personsFeature(2, []);
      const feature = port.features.get(own);
      if (feature) port.features.set(own, { ...feature, marker: featureMarker(created.id) });
    });
    const run = await runOf(item, 'awaiting-decision', 'wait');
    // No second feature: the one with ECF's marker is linked again and taken.
    expect(port.features.size).toBe(1);
    expect(port.features.get(own)?.tasks).toEqual([item.id]);
    expect(await featureRow(run.ID)).toMatchObject({ feature: own, origin: 'created' });
  });

  it('is named by a developer when several are linked', async () => {
    const item = await requirement((created) => {
      personsFeature(3, [created.id]);
      personsFeature(4, [created.id]);
    });
    const run = await runOf(item, 'failed', 'feature');
    expect(await reasonOf(run.ID)).toBe(
      'The requirement has several features linked: 6-103, 6-104. A developer names the one this run works for.',
    );
    expect(port.features.size).toBe(2);

    const refused = await POST(
      `${RUNS}/Runs(${run.ID})/nameFeature`,
      { feature: '6-999' },
      as('developer'),
    ).then(
      () => undefined,
      (error: { response?: { status: number; data?: { error?: { message: string } } } }) =>
        error.response,
    );
    expect(refused?.status).toBe(409);
    expect(refused?.data?.error?.message).toBe(
      `No feature "6-999" is linked to ${item.displayId}. Linked: 6-103, 6-104.`,
    );

    await POST(`${RUNS}/Runs(${run.ID})/nameFeature`, { feature: '6-104' }, as('developer'));
    await runOf(item, 'awaiting-decision', 'wait');
    expect(await featureRow(run.ID)).toMatchObject({
      displayid: '6-104',
      origin: 'named',
      setby: 'developer',
    });
    expect(port.features.size).toBe(2);
  });

  it('gets the pull request of the code as a link, once', async () => {
    const item = await requirement();
    const run = await runOf(item, 'awaiting-decision', 'wait');
    const link = { name: 'Code, pull request 12', url: 'https://git.example.com/pull/12' };
    await linkToFeatureOfRun(run.ID, link);
    await linkToFeatureOfRun(run.ID, link);
    const [feature] = [...port.features.values()];
    expect(
      port.links.get(feature?.id as string)?.filter((each) => each.name !== 'ECF run'),
    ).toEqual([link]);
    // A refusal of Cloud ALM stops nothing.
    port.writeFailure = new Error('Cloud ALM answered 503');
    await expect(
      linkToFeatureOfRun(run.ID, { name: 'Other', url: 'https://git.example.com/pull/13' }),
    ).resolves.toBeUndefined();
  });

  it('is set to in implementation once code of the run is on a transport request', async () => {
    const item = await requirement();
    const run = await runOf(item, 'awaiting-decision', 'wait');
    const [feature] = [...port.features.values()];
    expect(await startImplementationOfRun(run.ID, 'system-check', 'A4HK900200')).toBe(
      'The feature 6-1 was set to "in implementation" in Cloud ALM: its code is on the transport request A4HK900200.',
    );
    expect(port.features.get(feature?.id as string)?.status).toBe('IN_REALIZATION');
    expect((await featureRow(run.ID))?.implementationat).not.toBeNull();
    const audit = await rows(
      `SELECT action FROM ecf_AuditEvents WHERE subjectId = '${run.ID}' AND action = 'run.feature-in-implementation'`,
    );
    expect(audit).toHaveLength(1);
    // A second deployment finds it there and says nothing.
    expect(await startImplementationOfRun(run.ID, 'system-check', 'A4HK900200')).toBeUndefined();
  });

  it('notes it when Cloud ALM does not let the feature change its status, and goes on', async () => {
    const item = await requirement();
    const run = await runOf(item, 'awaiting-decision', 'wait');
    port.statusRefusal = 'Feature status transition from NOT_PLANNED is not allowed.';
    const note = await startImplementationOfRun(run.ID, 'system-check', 'A4HK900200');
    expect(note).toContain('could not be set to "in implementation"');
    expect((await featureRow(run.ID))?.note).toContain(
      'transition from NOT_PLANNED is not allowed',
    );
  });

  it("is ECF's own where ECF created it or set its status: the reader calls neither a change of a person", async () => {
    const item = await requirement();
    const run = await runOf(item, 'awaiting-decision', 'wait');
    const [created] = [...port.features.values()];
    const id = created?.id as string;
    // The feature as the reading at intervals finds it in Cloud ALM.
    const feature: WorkItem = {
      kind: 'feature',
      id,
      projectId: item.projectId,
      type: 'CALMFEAT',
      displayId: '6-1',
      changedAt: '2026-12-08T12:00:00Z',
      fields: { title: 'Shipping costs of an order', status: 'CREATED', tags: [] },
    };
    const origins = async () =>
      (
        await rows(
          `SELECT field, toValue, origin FROM ecf_WorkItemTransitions WHERE workItem = '${id}' ORDER BY detectedAt, field`,
        )
      ).map((row) => `${row.field} ${row.tovalue} ${row.origin}`);
    port.put(feature);
    await readWorkItems(port, item.projectId, 'feature');
    expect(await origins()).toEqual(['$appeared "CALMFEAT" ecf']);

    await startImplementationOfRun(run.ID, 'system-check', 'A4HK900200');
    port.put({
      ...feature,
      changedAt: '2026-12-08T12:05:00Z',
      fields: { ...feature.fields, status: 'IN_REALIZATION' },
    });
    await readWorkItems(port, item.projectId, 'feature');
    expect(await origins()).toEqual(['$appeared "CALMFEAT" ecf', 'status "IN_REALIZATION" ecf']);
    // What a person does to it afterwards is theirs.
    port.put({
      ...feature,
      changedAt: '2026-12-08T12:10:00Z',
      fields: { ...feature.fields, status: 'IN_TESTING' },
    });
    await readWorkItems(port, item.projectId, 'feature');
    expect((await origins()).at(-1)).toBe('status "IN_TESTING" external');
  });

  it("is a person's where ECF did not set the status: nothing is left that would explain it", async () => {
    // A feature of somebody else comes first, so that the one of this run gets a key of its own.
    const item = await requirement(() => personsFeature(7, []));
    const run = await runOf(item, 'awaiting-decision', 'wait');
    const created = [...port.features.values()].find((each) => each.marker !== null);
    const id = created?.id as string;
    const feature: WorkItem = {
      kind: 'feature',
      id,
      projectId: item.projectId,
      type: 'CALMFEAT',
      displayId: '6-2',
      changedAt: '2026-12-08T12:00:00Z',
      fields: { title: 'Shipping costs of an order', status: 'CREATED', tags: [] },
    };
    port.put(feature);
    await readWorkItems(port, item.projectId, 'feature');
    // Cloud ALM refuses the status, and a person sets it a minute later.
    port.statusRefusal = 'Feature status transition from CREATED is not allowed.';
    await startImplementationOfRun(run.ID, 'system-check', 'A4HK900200');
    port.put({
      ...feature,
      changedAt: '2026-12-08T12:05:00Z',
      fields: { ...feature.fields, status: 'IN_REALIZATION' },
    });
    await readWorkItems(port, item.projectId, 'feature');
    expect(
      await rows(
        `SELECT origin FROM ecf_WorkItemTransitions WHERE workItem = '${id}' AND field = 'status'`,
      ),
    ).toEqual([{ origin: 'external' }]);
  });

  it('is refused in a template when ECF may not write to Cloud ALM', () => {
    const step = { id: 'create-feature', type: 'cloud-alm', action: 'create-feature' } as const;
    const executor = new FeatureExecutor();
    expect(executor.problems(step, { id: 'feature' })).toEqual([]);
    const writer = port.writer;
    port.writer = undefined;
    expect(executor.problems(step, { id: 'feature' })).toEqual([
      'Step "create-feature" creates a feature in Cloud ALM, but writing to Cloud ALM is switched off for this installation.',
    ]);
    port.writer = writer;
  });
});
