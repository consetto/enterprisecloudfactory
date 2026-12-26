import type { WorkItem } from '@ecf/core';
import { CHECK_RESULT_SCHEMA, decodeCheckTask } from '@ecf/step-runner';
import { beforeEach, describe, expect, it } from 'vitest';
import { CheckSteps } from '../../srv/checks/checks.ts';
import { OFFLINE_CHECK_NAME, OfflineCheckExecutor } from '../../srv/checks/offline-check.ts';
import { readPullRequests } from '../../srv/git/pull-requests.ts';
import {
  setGitProvider,
  setStepExecutor,
  setTemplateSource,
  setWorkItemPort,
} from '../../srv/ports.ts';
import { readRunnerJobs } from '../../srv/runner/generation.ts';
import { handleTransitions } from '../../srv/runs/transitions.ts';
import { SystemCheckExecutor } from '../../srv/systems/system-check.ts';
import { FakeWorkItems } from './fake-work-items.ts';
import { commitOf, MemoryGit, REPOSITORY } from './memory-git.ts';
import { MemoryTemplates, readProjects, until } from './stand-ins.ts';
import { as, backend } from './support.ts';

const ABAPGIT =
  '<?xml version="1.0" encoding="utf-8"?>\n<asx:abap xmlns:asx="http://www.sap.com/abapxml" version="1.0"><asx:values><DATA><MASTER_LANGUAGE>E</MASTER_LANGUAGE><STARTING_FOLDER>/src/</STARTING_FOLDER><FOLDER_LOGIC>PREFIX</FOLDER_LOGIC></DATA></asx:values></asx:abap>\n';
const CLASS = 'src/zcl_tax.clas.abap';
const TESTS = 'src/zcl_tax.clas.testclasses.abap';
const source = (body: string) =>
  `CLASS zcl_tax DEFINITION PUBLIC FINAL CREATE PUBLIC.
  PUBLIC SECTION.
    METHODS tax
      IMPORTING amount        TYPE i
      RETURNING VALUE(result) TYPE i.
ENDCLASS.
CLASS zcl_tax IMPLEMENTATION.
  METHOD tax.
${body}
  ENDMETHOD.
ENDCLASS.
`;
const TEST_SOURCE = `CLASS ltc_tax DEFINITION FINAL FOR TESTING DURATION SHORT RISK LEVEL HARMLESS.
  PRIVATE SECTION.
    METHODS takes_the_rate FOR TESTING.
    METHODS needs_the_system FOR TESTING.
ENDCLASS.
CLASS ltc_tax IMPLEMENTATION.
  METHOD takes_the_rate.
    cl_abap_unit_assert=>assert_equals( exp = 19 act = NEW zcl_tax( )->tax( 100 ) ).
  ENDMETHOD.
  METHOD needs_the_system.
    cl_abap_unit_assert=>assert_equals( exp = 0 act = NEW zcl_tax( )->tax( 0 ) ).
  ENDMETHOD.
ENDCLASS.
`;
const OLD = 'src/zcl_old.clas.abap';
const OLD_SOURCE = `CLASS zcl_old DEFINITION PUBLIC.
  PUBLIC SECTION.
    METHODS run.
ENDCLASS.
CLASS zcl_old IMPLEMENTATION.
  METHOD run.
    WRITE never_declared.
  ENDMETHOD.
ENDCLASS.
`;
const base = (more: Record<string, string> = {}): Record<string, string> => ({
  '.abapgit.xml': ABAPGIT,
  [CLASS]: source('    result = amount * 19 / 100.'),
  [TESTS]: TEST_SOURCE,
  ...more,
});

const template = (checks: string, more = '') => `schema: ecf/template/v1
id: offline
name: Checks without a system
start:
  workItem: requirement
  when: { field: tags, becomes: ecf-offline }
stages:
  - id: review
    maxRounds: 4
    steps:
      - id: offline
        type: check
        checks: [${checks}]
        target: offline
        publish: { store: pull-request, as: [check] }
${more}
    gate:
      onReject: { returnTo: review, after: commit }
  - id: approval
    gate:
      approval: { channel: pull-request, by: Reviewer }
`;

const port = new FakeWorkItems();
const git = new MemoryGit(base());
const templates = new MemoryTemplates();
setWorkItemPort(port);
setTemplateSource(templates);
setGitProvider(git);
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
const runOf = (item: WorkItem, status: string) =>
  until(async () => {
    const { data } = await GET(`${RUNS}/Runs?$filter=workItem eq '${item.id}'`, as('viewer'));
    const [found] = data.value as Run[];
    return found?.status === status && found;
  }, `a run of ${item.displayId} that is ${status}`);
const kept = async (id: string) =>
  (
    await rows(
      `SELECT content FROM ecf_Artifacts WHERE run_ID = '${id}' AND kind = 'offline-check' ORDER BY createdAt`,
    )
  ).map((row) => JSON.parse(row.content as string));
const reasonOf = async (id: string) =>
  (
    await rows(
      `SELECT reason FROM ecf_StepExecutions WHERE run_ID = '${id}' AND state = 'failed' ORDER BY dispatchedAt DESC`,
    )
  )[0]?.reason as string | undefined;
const jobOf = (runId: string) =>
  until(async () => {
    const found = await rows(
      `SELECT * FROM ecf_RunnerJobs WHERE run_ID = '${runId}' AND state = 'started'`,
    );
    return found[0] as Record<string, string> | undefined;
  }, 'the job of the unit tests');

let counter = 0;
/** A run of the template with a pull request at a commit that holds these files. */
async function run(
  files: Record<string, string>,
  status: string,
  options: { checks?: string; more?: string } = {},
) {
  counter += 1;
  const projectId = `00000000-0000-0000-0012-${String(counter).padStart(12, '0')}`;
  port.projects.set(projectId, { id: projectId, name: `Project ${counter}` });
  await POST(`${ADMIN}/connectProject`, { projectId }, as('system-admin'));
  await POST(
    `${ADMIN}/Projects('${projectId}')/connectRepository`,
    { repository: REPOSITORY },
    as('system-admin'),
  );
  templates.put('offline', template(options.checks ?? 'abaplint', options.more));
  const item: WorkItem = {
    kind: 'task',
    id: `${projectId.slice(0, 24)}${String(counter).padStart(4, '0')}${projectId.slice(28)}`,
    projectId,
    type: 'CALMREQU',
    displayId: `12-${counter}`,
    changedAt: `2026-12-09T10:00:${String(counter % 60).padStart(2, '0')}.000000Z`,
    fields: { title: 'Tax on an amount', status: 'CIPREQUINP', tags: [] },
  };
  port.put(item);
  await readProjects(port, projectId);
  await POST(
    '/odata/v4/template/activate',
    { project: projectId, template: 'offline' },
    as('process-admin'),
  );
  port.put({
    ...item,
    fields: { ...item.fields, tags: ['ecf-offline'] },
    changedAt: `2026-12-09T11:00:${String(counter % 60).padStart(2, '0')}.000000Z`,
  });
  await readProjects(port, projectId);
  await handleTransitions(port);
  const waiting = await runOf(item, 'failed');
  const number = 300 + counter;
  git.push(number, commitOf(1), files);
  await POST(`${RUNS}/Runs(${waiting.ID})/attachPullRequest`, { number }, as('developer'));
  return { item, number, run: await runOf(item, status) };
}

/** What the job of a pipeline run returns, as the step program writes it. */
function testsOf(
  id: string,
  tests: Record<string, unknown>[],
  change: Record<string, unknown> = {},
) {
  const pipeline = git.pipelines.get(id);
  if (!pipeline) throw new Error(`No pipeline run ${id}.`);
  return JSON.stringify({
    schema: CHECK_RESULT_SCHEMA,
    key: decodeCheckTask(pipeline.inputs.task as string).key,
    head: pipeline.inputs.head_sha,
    tool: 'abaplint transpiler 2.14.15',
    tests: tests.map((entry) => ({
      object: 'ZCL_TAX',
      file: TESTS,
      testClass: 'ltc_tax',
      message: null,
      ...entry,
    })),
    notRun: [],
    seconds: 2,
    ...change,
  });
}
const PASSED = { method: 'takes_the_rate', state: 'passed' };
const NOT_RUN = { method: 'needs_the_system', state: 'not-run', message: 'Void type: INT4_TABLE' };

beforeEach(async () => {
  await sql("UPDATE ecf_RunnerJobs SET state = 'abandoned' WHERE state IN ('started', 'taking')");
  git.revisions = new Map([[commitOf(0).replace(/0/g, 'b'), base()]]);
  git.checks = [];
  git.pipelines.clear();
  templates.clear();
  setTemplateSource(templates);
  setGitProvider(git);
  setStepExecutor('check', new CheckSteps(new OfflineCheckExecutor(), new SystemCheckExecutor()));
});

describe('abaplint on the commit of a pull request', () => {
  it('passes a change that is in order, and says which configuration it used', async () => {
    const at = await run(
      base({ [CLASS]: source('    result = amount * 7 / 100.') }),
      'awaiting-decision',
    );
    const [record] = await kept(at.run.ID);
    expect(record).toMatchObject({
      repository: REPOSITORY,
      pullRequest: at.number,
      commit: commitOf(1),
      outcome: 'passed',
      findings: [],
      elsewhere: 0,
      notRun: [],
    });
    expect(record.checks).toHaveLength(1);
    expect(record.checks[0]).toMatchObject({ check: 'abaplint', status: 'passed' });
    expect(record.checks[0].detail).toContain(
      'with the configuration delivered with ECF: the repository has no abaplint.json',
    );
    const [check] = git.checks;
    expect(check).toMatchObject({
      commit: commitOf(1),
      name: OFFLINE_CHECK_NAME,
      state: 'passed',
      title: 'Passed: 0 errors, 0 warnings',
      findings: [],
    });
    expect(check?.summary).toContain('No AI agent took part.');
    expect(at.run.stage).toBe('approval');
  });

  it('blocks on a finding in a file of the change, at its line, and passes the commit that repairs it', async () => {
    const at = await run(
      base({ [CLASS]: source('    result = never_declared.') }),
      'awaiting-change',
    );
    const [record] = await kept(at.run.ID);
    expect(record.outcome).toBe('blocked');
    expect(record.findings).toEqual([
      {
        severity: 'error',
        check: 'abaplint',
        rule: 'check_syntax',
        object: 'CLAS ZCL_TAX',
        path: CLASS,
        line: 9,
        message: expect.stringContaining('never_declared'),
      },
    ]);
    const [check] = git.checks;
    expect(check).toMatchObject({ state: 'failed', title: 'Blocked: 1 error, 0 warnings' });
    expect(check?.findings).toEqual([
      {
        path: CLASS,
        line: 9,
        severity: 'error',
        title: 'abaplint: check_syntax',
        message: expect.stringContaining('never_declared'),
      },
    ]);

    // A commit after it sends the run back to the check, which passes it.
    git.push(at.number, commitOf(2), base({ [CLASS]: source('    result = amount.') }));
    await readPullRequests(git);
    await runOf(at.item, 'awaiting-decision');
    expect((await kept(at.run.ID))[1]).toMatchObject({ commit: commitOf(2), outcome: 'passed' });
  });

  it('does not count what it finds in files the change does not touch', async () => {
    git.revisions.set('b'.repeat(40), base({ [OLD]: OLD_SOURCE }));
    const at = await run(
      base({ [OLD]: OLD_SOURCE, [CLASS]: source('    result = amount * 7 / 100.') }),
      'awaiting-decision',
    );
    const [record] = await kept(at.run.ID);
    expect(record).toMatchObject({ outcome: 'passed', findings: [], elsewhere: 1 });
    expect(git.checks[0]?.summary).toContain(
      'abaplint also reports 1 finding in files this change does not touch.',
    );
  });

  it('takes its configuration from the protected branch, whatever the change makes of it', async () => {
    const strict = JSON.stringify({
      global: { files: '/src/**/*.*' },
      syntax: { version: 'v757', errorNamespace: '^Z' },
      rules: { line_length: { length: 30 } },
    });
    git.revisions.set('b'.repeat(40), base({ 'abaplint.json': strict }));
    // The change switches every rule off for itself.
    const at = await run(
      base({
        'abaplint.json': '{"global":{"files":"/src/**/*.*"},"rules":{}}',
        [CLASS]: source('    result = amount * 7 / 100.'),
      }),
      'awaiting-change',
    );
    const [record] = await kept(at.run.ID);
    expect(record.outcome).toBe('blocked');
    expect(record.checks[0].detail).toContain('with the configuration of the repository');
    expect(
      record.findings.every((finding: { rule: string }) => finding.rule === 'line_length'),
    ).toBe(true);
  });

  it('is incomplete, never passed, when it could not run', async () => {
    git.revisions.set('b'.repeat(40), base({ 'abaplint.json': '{ no json' }));
    const at = await run(base({ [CLASS]: source('    result = amount.') }), 'awaiting-change');
    const [record] = await kept(at.run.ID);
    expect(record.outcome).toBe('incomplete');
    expect(record.checks[0]).toMatchObject({ check: 'abaplint', status: 'not-run' });
    expect(record.notRun[0]).toContain('The abaplint configuration cannot be read');
    expect(git.checks[0]).toMatchObject({ state: 'neutral' });
  });
});

describe('the unit tests of a commit, without a system', () => {
  const changed = () => base({ [CLASS]: source('    result = amount * 19 / 100.\n    " changed') });

  it('run in a job of the pipeline, after abaplint found nothing that blocks', async () => {
    const at = await run(changed(), 'awaiting-step', { checks: 'abaplint, unit-tests' });
    const job = await jobOf(at.run.ID);
    expect(job).toMatchObject({
      kind: 'unit-tests',
      pipeline: 'ecf-check-dispatch.yml',
      headcommit: commitOf(1),
    });
    const pipeline = git.pipelines.get(job.pipelinerun as string);
    expect(pipeline?.branch).toBe('main');
    expect(pipeline?.inputs.head_sha).toBe(commitOf(1));
    // The first attempt found no pull request; the one after it was attached starts the job.
    expect(decodeCheckTask(pipeline?.inputs.task as string)).toMatchObject({
      key: `${at.run.ID}:review:1:offline:2`,
      folder: 'src',
    });
    // Nothing is reported while the tests run.
    expect(git.checks).toEqual([]);

    git.finish(job.pipelinerun as string, {
      'result.json': testsOf(job.pipelinerun as string, [
        PASSED,
        { method: 'needs_the_system', state: 'passed' },
      ]),
    });
    expect((await readRunnerJobs(git)).taken).toBe(1);
    await runOf(at.item, 'awaiting-decision');
    const [record] = await kept(at.run.ID);
    expect(record.outcome).toBe('passed');
    expect(
      record.checks.map((check: { check: string; status: string }) => [check.check, check.status]),
    ).toEqual([
      ['abaplint', 'passed'],
      ['unit-tests', 'passed'],
    ]);
    expect(record.checks[1].detail).toBe(
      '2 passed, 0 failed, 0 not run without a system, abaplint transpiler 2.14.15',
    );
    expect(git.checks).toHaveLength(1);
  });

  it('block on a test that fails, at the line of the test', async () => {
    const at = await run(changed(), 'awaiting-step', { checks: 'abaplint, unit-tests' });
    const job = await jobOf(at.run.ID);
    git.finish(job.pipelinerun as string, {
      'result.json': testsOf(job.pipelinerun as string, [
        { method: 'takes_the_rate', state: 'failed', message: "Expected '19', got '7'" },
        { method: 'needs_the_system', state: 'passed' },
      ]),
    });
    await readRunnerJobs(git);
    await runOf(at.item, 'awaiting-change');
    const [record] = await kept(at.run.ID);
    expect(record.outcome).toBe('blocked');
    expect(record.findings).toEqual([
      {
        severity: 'error',
        check: 'unit-tests',
        object: 'CLAS ZCL_TAX',
        path: TESTS,
        line: 7,
        message: "ltc_tax->takes_the_rate: Expected '19', got '7'",
      },
    ]);
    expect(git.checks[0]).toMatchObject({ state: 'failed', title: 'Blocked: 1 error, 0 warnings' });
    expect(git.checks[0]?.findings?.[0]).toMatchObject({ path: TESTS, line: 7 });
  });

  it('show a test that needs a system as not run, which does not stop the stage', async () => {
    const at = await run(changed(), 'awaiting-step', { checks: 'abaplint, unit-tests' });
    const job = await jobOf(at.run.ID);
    git.finish(job.pipelinerun as string, {
      'result.json': testsOf(job.pipelinerun as string, [PASSED, NOT_RUN]),
    });
    await readRunnerJobs(git);
    await runOf(at.item, 'awaiting-decision');
    const [record] = await kept(at.run.ID);
    expect(record).toMatchObject({ outcome: 'passed', notRunBlocks: false });
    expect(record.notRun).toEqual([
      'unit test ZCL_TAX ltc_tax->needs_the_system: Void type: INT4_TABLE',
    ]);
    expect(record.checks[1].detail).toContain('1 passed, 0 failed, 1 not run without a system');
    const [check] = git.checks;
    expect(check).toMatchObject({
      state: 'passed',
      title: 'Passed: 0 errors, 0 warnings, 1 not run',
    });
    expect(check?.summary).toContain(
      '**Not checked without a system** (shown, and not counted as passed)',
    );
  });

  it('are not shown as passed where none ran: code without tests, or tests that all need a system', async () => {
    const without = await run(changed(), 'awaiting-step', { checks: 'unit-tests' });
    const first = await jobOf(without.run.ID);
    git.finish(first.pipelinerun as string, {
      'result.json': testsOf(first.pipelinerun as string, []),
    });
    await readRunnerJobs(git);
    await runOf(without.item, 'awaiting-decision');
    expect((await kept(without.run.ID))[0].checks).toEqual([
      {
        check: 'unit-tests',
        status: 'no-tests',
        detail: '0 passed, 0 failed, 0 not run without a system, abaplint transpiler 2.14.15',
      },
    ]);

    const needing = await run(changed(), 'awaiting-step', { checks: 'unit-tests' });
    const second = await jobOf(needing.run.ID);
    git.finish(second.pipelinerun as string, {
      'result.json': testsOf(second.pipelinerun as string, [NOT_RUN]),
    });
    await readRunnerJobs(git);
    await runOf(needing.item, 'awaiting-decision');
    expect((await kept(needing.run.ID))[0].checks).toEqual([
      {
        check: 'unit-tests',
        status: 'not-run',
        detail: '0 passed, 0 failed, 1 not run without a system, abaplint transpiler 2.14.15',
      },
    ]);
  });

  it('stop the stage for a test that needs a system where the template says so', async () => {
    const at = await run(changed(), 'awaiting-step', {
      checks: 'abaplint, unit-tests',
      more: '        notRun: block',
    });
    const job = await jobOf(at.run.ID);
    git.finish(job.pipelinerun as string, {
      'result.json': testsOf(job.pipelinerun as string, [PASSED, NOT_RUN]),
    });
    await readRunnerJobs(git);
    await runOf(at.item, 'awaiting-change');
    const [record] = await kept(at.run.ID);
    expect(record).toMatchObject({ outcome: 'incomplete', notRunBlocks: true });
    expect(git.checks[0]).toMatchObject({ state: 'neutral' });
  });

  it('are not started when abaplint already blocks', async () => {
    const at = await run(
      base({ [CLASS]: source('    result = never_declared.') }),
      'awaiting-change',
      {
        checks: 'abaplint, unit-tests',
      },
    );
    expect(git.pipelines.size).toBe(0);
    const [record] = await kept(at.run.ID);
    expect(record.checks[1]).toEqual({
      check: 'unit-tests',
      status: 'not-run',
      detail: 'Not started: abaplint found what stops the stage, and the tests wait for that.',
    });
  });

  it('say so when the code could not be translated at all', async () => {
    const at = await run(changed(), 'awaiting-step', { checks: 'unit-tests' });
    const job = await jobOf(at.run.ID);
    git.finish(job.pipelinerun as string, {
      'result.json': testsOf(job.pipelinerun as string, [], {
        notRun: [
          'The code could not be translated to run its tests without an SAP system: unknown table',
        ],
      }),
    });
    await readRunnerJobs(git);
    await runOf(at.item, 'awaiting-decision');
    const [record] = await kept(at.run.ID);
    expect(record.checks).toEqual([
      {
        check: 'unit-tests',
        status: 'not-run',
        detail: '0 passed, 0 failed, 0 not run without a system, abaplint transpiler 2.14.15',
      },
    ]);
    expect(record.notRun[0]).toContain('unit tests: The code could not be translated');
  });

  it('take no result that is for another commit, or from a run that did not call the pinned check', async () => {
    const other = await run(changed(), 'awaiting-step', { checks: 'unit-tests' });
    const first = await jobOf(other.run.ID);
    git.finish(first.pipelinerun as string, {
      'result.json': testsOf(first.pipelinerun as string, [PASSED], { head: 'd'.repeat(40) }),
    });
    await readRunnerJobs(git);
    await runOf(other.item, 'failed');
    expect(await reasonOf(other.run.ID)).toContain(
      'for another step or another commit than ECF asked for',
    );

    const moving = await run(changed(), 'awaiting-step', { checks: 'unit-tests' });
    const second = await jobOf(moving.run.ID);
    git.finish(
      second.pipelinerun as string,
      { 'result.json': testsOf(second.pipelinerun as string, [PASSED]) },
      {
        called: [
          {
            pipeline: `${REPOSITORY}/.github/workflows/ecf-check.yml`,
            commit: 'f'.repeat(40),
            pinned: false,
          },
        ],
      },
    );
    await readRunnerJobs(git);
    await runOf(moving.item, 'failed');
    expect(await reasonOf(moving.run.ID)).toContain(
      'it called ecf-check.yml by a name that can move, not by its commit',
    );
    expect(git.checks).toEqual([]);
  });

  it('are refused in a template that names a check ECF does not run without a system', () => {
    const executor = new OfflineCheckExecutor();
    const step = {
      id: 'offline',
      type: 'check',
      target: 'offline',
      checks: ['abaplint', 'atc'],
    } as const;
    expect(executor.problems(step, { id: 'review' })).toEqual([
      'Step "offline" names checks ECF does not run without a system: atc. Possible: abaplint, unit-tests.',
    ]);
  });
});

describe('a finding in the pull request', () => {
  it('links to its line in the diff view of the run, where the address of ECF is known', async () => {
    setStepExecutor(
      'check',
      new CheckSteps(
        new OfflineCheckExecutor({ publicUrl: 'https://ecf.example.com/' }),
        new SystemCheckExecutor(),
      ),
    );
    const at = await run(
      base({ [CLASS]: source('    result = never_declared.') }),
      'awaiting-change',
    );
    expect(git.checks[0]?.summary).toContain(
      `[\`${CLASS}:9\`](https://ecf.example.com/runs/${at.run.ID}?path=${encodeURIComponent(CLASS)}&line=9)`,
    );
  });
});
