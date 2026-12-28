import { type AbapSystemPort, deploy, planDeployment } from '@ecf/abap-deploy';
import { changesBetween, readRepository } from '@ecf/abapgit';
import type { StepRequest, StepResult, WorkItem } from '@ecf/core';
import cds from '@sap/cds';
import { beforeEach, describe, expect, it } from 'vitest';
import { FakeSystem } from '../../packages/abap-deploy/test/fake-system.ts';
import { classXml, packageXml, settings } from '../../packages/abapgit/test/fixture.ts';
import { readPullRequests } from '../../srv/git/pull-requests.ts';
import {
  setDeploymentTarget,
  setGitProvider,
  setStepExecutor,
  setTemplateSource,
  setWorkItemPort,
} from '../../srv/ports.ts';
import { handleTransitions } from '../../srv/runs/transitions.ts';
import {
  beginFeatureCheck,
  endFeatureCheck,
  outdateChecks,
} from '../../srv/systems/outdated-checks.ts';
import { SYSTEM_CHECK_NAME, SystemCheckExecutor } from '../../srv/systems/system-check.ts';
import { FakeWorkItems } from './fake-work-items.ts';
import { BASE, commitOf, MemoryGit, REPOSITORY } from './memory-git.ts';
import { MemoryTemplates, readProjects, until } from './stand-ins.ts';
import { as, backend } from './support.ts';

const CLASS = 'src/zcl_order.clas.abap';
const TESTS = 'src/zcl_order.clas.testclasses.abap';
const source = (body: string) =>
  `CLASS zcl_order DEFINITION PUBLIC.\nENDCLASS.\nCLASS zcl_order IMPLEMENTATION.\n${body}\nENDCLASS.\n`;
const MANIFEST = `schema: ecf/manifest/v1
abap:
  package: ZORDERS
  packageIn: { sandbox: $ORDERS }
  newPackages:
    development: { softwareComponent: HOME, transportLayer: ZDEV }
`;
const baseFiles: Record<string, string> = {
  '.abapgit.xml': settings(),
  '.ecf/manifest.yaml': MANIFEST,
  'src/package.devc.xml': packageXml('Orders'),
  'src/zcl_order.clas.xml': classXml('ZCL_ORDER', 'Orders'),
  [CLASS]: source('  " as it was'),
};
const changed = (body: string, more: Record<string, string> = {}) => ({
  ...baseFiles,
  [CLASS]: source(body),
  ...more,
});
const NEW_CLASS = {
  'src/zcl_new.clas.xml': classXml('ZCL_NEW', 'New'),
  'src/zcl_new.clas.abap':
    'CLASS zcl_new DEFINITION PUBLIC.\nENDCLASS.\nCLASS zcl_new IMPLEMENTATION.\nENDCLASS.\n',
};

const template = (step: string, name = 'system-check') => `schema: ecf/template/v1
id: ${name}
name: System check
start:
  workItem: requirement
  when: { field: tags, becomes: ecf-system-check }
stages:
  - id: check
    maxRounds: 4
    steps:
      - id: system
        type: check
${step}
    gate:
      onReject: { returnTo: check, after: commit }
  - id: approval
    gate:
      approval: { channel: pull-request, by: Reviewer }
`;
/** A sandbox check, the approval, and then the deployment of what was approved. */
const AFTER_APPROVAL = `schema: ecf/template/v1
id: deliver-after-approval
name: Deliver after the approval
start:
  workItem: requirement
  when: { field: tags, becomes: ecf-system-check }
stages:
  - id: check
    maxRounds: 4
    steps:
      - id: system
        type: check
        checks: [syntax, abap-unit]
        target: sandbox
    gate:
      onReject: { returnTo: check, after: commit }
  - id: approval
    gate:
      approval: { channel: pull-request, by: Reviewer }
  - id: delivery
    steps:
      - id: deliver
        type: check
        checks: [syntax, abap-unit]
        target: development
        workItemStatus: [CIPREQUINP]
        transport: ecf
        publish: { store: pull-request, as: [check] }
`;
/** A sandbox that keeps what was checked: the checks of a run build on each other. */
const SANDBOX = `        checks: [syntax, abap-unit]
        target: sandbox
        restore: keep
        publish: { store: pull-request, as: [check] }`;
/** The default: ECF brings the sandbox back to what it held, after every check. */
const SANDBOX_RESTORED = `        checks: [syntax, abap-unit]
        target: sandbox
        publish: { store: pull-request, as: [check] }`;
/** The ATC, left out for classes: what a project does whose check variant has nothing for a type. */
const ATC_EXCEPT = `        checks: [syntax, atc]
        atcExcept: [CLAS]
        target: sandbox
        restore: keep
        publish: { store: pull-request, as: [check] }`;
const DEVELOPMENT = `        checks: [syntax]
        target: development
        unapproved: allow
        workItemStatus: [CIPREQUINP]`;

const port = new FakeWorkItems();
const git = new MemoryGit(baseFiles);
const templates = new MemoryTemplates();
setWorkItemPort(port);
setTemplateSource(templates);
setGitProvider(git);
const { test, sql } = backend();
const { POST, GET } = test;
const ADMIN = '/odata/v4/admin';
const RUNS = '/odata/v4/run';
const rows = async (query: string) => (await sql(query)).rows;

/** A system that holds the repository as the governing branch has it, in the package of a role. */
async function systemWith(rootPackage: string): Promise<FakeSystem> {
  const system = new FakeSystem();
  const read = (files: Record<string, string>) =>
    readRepository(new Map(Object.entries(files)), { rootPackage });
  const base = read(baseFiles);
  const planned = planDeployment(changesBetween(read({ '.abapgit.xml': settings() }), base), base);
  if (!('plan' in planned)) throw new Error(planned.problems.join(' '));
  const report = await deploy(planned.plan, system);
  if (report.outcome !== 'deployed') throw new Error(report.problems.join(' '));
  system.calls.length = 0;
  system.changes.length = 0;
  return system;
}
const portOf = (label: string, system: FakeSystem): AbapSystemPort => ({
  label,
  open: async () => system,
});

interface Run {
  ID: string;
  status: string;
  stage: string;
}

let sandbox: FakeSystem;
let counter = 0;
/** A project with repository, systems and template, and a run with a pull request at a commit. */
async function run(
  files: Record<string, string>,
  status: string,
  options: { template?: string; itemStatus?: string } = {},
) {
  counter += 1;
  const projectId = `00000000-0000-0000-0008-${String(counter).padStart(12, '0')}`;
  port.projects.set(projectId, { id: projectId, name: `Project ${counter}` });
  await POST(`${ADMIN}/connectProject`, { projectId }, as('system-admin'));
  await POST(
    `${ADMIN}/Projects('${projectId}')/connectRepository`,
    { repository: REPOSITORY },
    as('system-admin'),
  );
  const name = (system: string, role: string) =>
    POST(`${ADMIN}/Projects('${projectId}')/nameSapSystem`, { system, role }, as('system-admin'));
  await name('SBX', 'sandbox');
  await name('DEV', 'development');
  const item: WorkItem = {
    kind: 'task',
    id: `${projectId.slice(0, 24)}${String(counter).padStart(4, '0')}${projectId.slice(28)}`,
    projectId,
    type: 'CALMREQU',
    displayId: `8-${counter}`,
    changedAt: `2026-12-05T10:00:${String(counter % 60).padStart(2, '0')}.000000Z`,
    fields: {
      title: 'Total of an order',
      status: options.itemStatus ?? 'CIPREQUINP',
      approvalState: null,
      tags: [],
    },
  };
  port.put(item);
  await readProjects(port, projectId);
  await POST(
    '/odata/v4/template/activate',
    { project: projectId, template: options.template ?? 'system-check' },
    as('process-admin'),
  );
  port.put({
    ...item,
    fields: { ...item.fields, tags: ['ecf-system-check'] },
    changedAt: `2026-12-05T11:00:${String(counter % 60).padStart(2, '0')}.000000Z`,
  });
  await readProjects(port, projectId);
  await handleTransitions(port);
  const waiting = await runOf(item, 'failed');
  const number = 200 + counter;
  git.push(number, commitOf(1), files);
  await POST(`${RUNS}/Runs(${waiting.ID})/attachPullRequest`, { number }, as('developer'));
  return { projectId, item, number, run: await runOf(item, status) };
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
      `SELECT content FROM ecf_Artifacts WHERE run_ID = '${id}' AND kind = 'system-check' ORDER BY createdAt`,
    )
  ).map((row) => JSON.parse(row.content as string));

const reasonOf = async (id: string) =>
  (
    await rows(
      `SELECT reason FROM ecf_StepExecutions WHERE run_ID = '${id}' AND state = 'failed' ORDER BY dispatchedAt DESC`,
    )
  )[0]?.reason;

beforeEach(async () => {
  // Every test has systems of its own; what earlier tests deployed is not in them.
  await sql('DELETE FROM ecf_DeployedObjects');
  git.checks = [];
  templates.clear();
  templates.put('system-check', template(SANDBOX));
  templates.put('restored', template(SANDBOX_RESTORED, 'restored'));
  templates.put('atc-except', template(ATC_EXCEPT, 'atc-except'));
  templates.put('to-development', template(DEVELOPMENT, 'to-development'));
  templates.put('deliver-after-approval', AFTER_APPROVAL);
  templates.put(
    'from-cloud-alm',
    template(`${DEVELOPMENT}\n        transport: cloud-alm`, 'from-cloud-alm'),
  );
  setTemplateSource(templates);
  setGitProvider(git);
  setStepExecutor('check', new SystemCheckExecutor());
  sandbox = await systemWith('$ORDERS');
  setDeploymentTarget('SBX', { role: 'sandbox', system: portOf('SBX', sandbox) });
  setDeploymentTarget('DEV', {
    role: 'development',
    system: portOf('DEV', await systemWith('ZORDERS')),
  });
});

describe('a system check in the sandbox', () => {
  it('brings the commit of the pull request into the package the manifest names, and checks it', async () => {
    const { run: found } = await run(changed('  " changed', NEW_CLASS), 'awaiting-decision');
    expect(found.stage).toBe('approval');
    // Only what the change touches is written: one class changed, one created.
    expect(sandbox.changes.filter((change) => change.startsWith('create '))).toEqual([
      'create CLAS ZCL_NEW',
    ]);
    expect(sandbox.objects.get('CLAS ZCL_NEW')?.package).toBe('$ORDERS');
    const [record] = await kept(found.ID);
    expect(record).toMatchObject({
      system: 'SBX',
      role: 'sandbox',
      rootPackage: '$ORDERS',
      commit: commitOf(1),
      base: BASE,
      transport: null,
      outcome: 'passed',
      deployment: 'deployed',
    });
    expect(record.objects).toEqual([
      { object: 'CLAS ZCL_NEW', package: '$ORDERS', result: 'created' },
      { object: 'CLAS ZCL_ORDER', package: '$ORDERS', result: 'changed' },
    ]);
    expect(
      await rows(
        `SELECT system, role, commit, outcome, checks FROM ecf_Deployments WHERE run_ID = '${found.ID}'`,
      ),
    ).toEqual([
      {
        system: 'SBX',
        role: 'sandbox',
        commit: commitOf(1),
        outcome: 'deployed',
        checks: 'passed',
      },
    ]);
    expect(
      await rows(
        `SELECT type, name, change FROM ecf_DeployedObjects WHERE run_ID = '${found.ID}' ORDER BY name`,
      ),
    ).toEqual([
      { type: 'CLAS', name: 'ZCL_NEW', change: 'created' },
      { type: 'CLAS', name: 'ZCL_ORDER', change: 'changed' },
    ]);
    expect(git.checks).toHaveLength(1);
    expect(git.checks[0]).toMatchObject({
      commit: commitOf(1),
      name: SYSTEM_CHECK_NAME,
      state: 'passed',
      title: 'Passed: deployed to SBX, 0 errors, 0 warnings',
    });
    expect(git.checks[0]?.summary).toContain('| CLAS ZCL\\_NEW | $ORDERS | created |');
    expect(git.checks[0]?.summary).toContain('No AI agent took part.');
  });

  it('blocks on what the system does not take, with the place, and goes on with the next commit', async () => {
    const at = await run(changed('  SYNTAX ERROR.'), 'awaiting-change');
    const [record] = await kept(at.run.ID);
    expect(record).toMatchObject({ outcome: 'blocked', deployment: 'failed' });
    expect(record.findings[0]).toMatchObject({ severity: 'error', check: 'deployment' });
    expect(git.checks[0]).toMatchObject({ state: 'failed' });
    // Nothing of the failed deployment stays: the class is as it was.
    expect(sandbox.objects.get('CLAS ZCL_ORDER')?.active?.get('main')).toBe(baseFiles[CLASS]);
    expect(
      await rows(`SELECT name FROM ecf_DeployedObjects WHERE run_ID = '${at.run.ID}'`),
    ).toEqual([]);

    git.push(at.number, commitOf(2), changed('  " repaired'));
    expect(await readPullRequests(git)).toMatchObject({ returned: 1 });
    await runOf(at.item, 'awaiting-decision');
    expect(
      (await kept(at.run.ID)).map((each) => `${each.commit.slice(0, 2)} ${each.outcome}`),
    ).toEqual(['11 blocked', '22 passed']);
    expect(sandbox.objects.get('CLAS ZCL_ORDER')?.active?.get('main')).toContain('" repaired');
  });

  it('leaves the ATC out for the object types the template names, and shows that', async () => {
    // The source would get a finding of the ATC: the system is not asked for a class.
    const at = await run(changed('  " ATC FINDING'), 'awaiting-decision', {
      template: 'atc-except',
    });
    const [record] = await kept(at.run.ID);
    expect(record).toMatchObject({ outcome: 'passed', deployment: 'deployed', findings: [] });
    expect(record.checks).toEqual([
      { check: 'syntax', object: 'CLAS ZCL_ORDER', status: 'passed' },
      {
        check: 'atc',
        object: 'CLAS ZCL_ORDER',
        status: 'left-out',
        reason: 'The ATC is left out for objects of type CLAS.',
      },
    ]);
    expect(sandbox.calls.some((call) => call.startsWith('atc '))).toBe(false);
    expect(git.checks[0]?.summary).toContain(
      '| atc | CLAS ZCL\\_ORDER | left-out: The ATC is left out for objects of type CLAS. |',
    );
  });

  it('blocks on a unit test that fails', async () => {
    const files = changed('  " changed', {
      [TESTS]:
        'CLASS ltc DEFINITION FOR TESTING.\nENDCLASS.\nCLASS ltc IMPLEMENTATION.\n  " FAILS\nENDCLASS.\n',
      'src/zcl_order.clas.xml': classXml('ZCL_ORDER', 'Orders').replace(
        '<UNICODE>X</UNICODE>',
        '<UNICODE>X</UNICODE>\n    <WITH_UNIT_TESTS>X</WITH_UNIT_TESTS>',
      ),
    });
    const at = await run(files, 'awaiting-change');
    const [record] = await kept(at.run.ID);
    expect(record).toMatchObject({ outcome: 'blocked', deployment: 'deployed' });
    expect(record.findings).toEqual([
      expect.objectContaining({
        severity: 'error',
        check: 'unit-tests',
        object: 'CLAS ZCL_ORDER',
        message: 'Expected 1, was 2.',
      }),
    ]);
    expect(record.checks).toContainEqual({
      check: 'unit-tests',
      object: 'CLAS ZCL_ORDER',
      status: 'failed',
    });
  });

  it('judges the same commit again when the step is repeated: a check that blocked still blocks', async () => {
    const files = changed('  " changed', {
      [TESTS]:
        'CLASS ltc DEFINITION FOR TESTING.\nENDCLASS.\nCLASS ltc IMPLEMENTATION.\n  " FAILS\nENDCLASS.\n',
      'src/zcl_order.clas.xml': classXml('ZCL_ORDER', 'Orders').replace(
        '<UNICODE>X</UNICODE>',
        '<UNICODE>X</UNICODE>\n    <WITH_UNIT_TESTS>X</WITH_UNIT_TESTS>',
      ),
    });
    // The commit is deployed and its unit test fails. Then the git provider does not take the
    // check, and the step fails after it kept the result.
    git.checkFailure = new Error('GitHub answered 503');
    const at = await run(files, 'failed');
    expect(await reasonOf(at.run.ID)).toContain('GitHub answered 503');
    expect(await kept(at.run.ID)).toMatchObject([{ outcome: 'blocked', deployment: 'deployed' }]);

    // A developer lets the step run again. The sandbox holds the commit already: the objects
    // of the change are checked again all the same, and the failing test blocks as before.
    await POST(`${RUNS}/Runs(${at.run.ID})/retry`, {}, as('developer'));
    await runOf(at.item, 'awaiting-change');
    const [, again] = await kept(at.run.ID);
    expect(again).toMatchObject({ outcome: 'blocked', deployment: 'unchanged', base: BASE });
    expect(again.objects).toEqual([
      { object: 'CLAS ZCL_ORDER', package: '$ORDERS', result: 'unchanged' },
    ]);
    expect(again.checks).toContainEqual({
      check: 'unit-tests',
      object: 'CLAS ZCL_ORDER',
      status: 'failed',
    });
    expect(git.checks.at(-1)).toMatchObject({ commit: commitOf(1), state: 'failed' });
    // What the sandbox holds of the run is still noted.
    expect(
      await rows(`SELECT name FROM ecf_DeployedObjects WHERE run_ID = '${at.run.ID}'`),
    ).toEqual([{ name: 'ZCL_ORDER' }]);
  });

  it('works against what the run deployed before: what a later commit drops is deleted again', async () => {
    const at = await run(changed('  " first', NEW_CLASS), 'awaiting-decision');
    expect(sandbox.objects.has('CLAS ZCL_NEW')).toBe(true);
    git.push(at.number, commitOf(2), changed('  " second'));
    expect(await readPullRequests(git)).toMatchObject({ returned: 1 });
    await until(async () => (await kept(at.run.ID)).length === 2, 'a second deployment');
    await runOf(at.item, 'awaiting-decision');
    const second = (await kept(at.run.ID))[1];
    expect(second).toMatchObject({ commit: commitOf(2), base: commitOf(1), outcome: 'passed' });
    expect(second.objects).toContainEqual({
      object: 'CLAS ZCL_NEW',
      package: '$ORDERS',
      result: 'deleted',
    });
    expect(sandbox.objects.has('CLAS ZCL_NEW')).toBe(false);
    expect(
      await rows(`SELECT name, change FROM ecf_DeployedObjects WHERE run_ID = '${at.run.ID}'`),
    ).toEqual([{ name: 'ZCL_ORDER', change: 'changed' }]);
  });

  it('refuses to deploy over what another open run has deployed there', async () => {
    const first = await run(changed('  " of the first run'), 'awaiting-decision');
    const second = await run(changed('  " of the second run'), 'failed');
    expect(await reasonOf(second.run.ID)).toBe(
      `Another open run has deployed another version of CLAS ZCL_ORDER (run ${first.run.ID} for ${first.item.displayId}) to SBX. ECF does not deploy over it.`,
    );
    expect(sandbox.objects.get('CLAS ZCL_ORDER')?.active?.get('main')).toContain(
      'of the first run',
    );
    // The same version is no collision, and neither is a run that has ended.
    await POST(`${RUNS}/Runs(${first.run.ID})/cancel`, {}, as('developer'));
    await POST(`${RUNS}/Runs(${second.run.ID})/retry`, {}, as('developer'));
    await runOf(second.item, 'awaiting-decision');
  });

  it('fails, for a retry, where the reason is not in the change', async () => {
    // No manifest on the governing branch.
    const without = { ...baseFiles };
    delete without['.ecf/manifest.yaml'];
    git.revisions.set(BASE, without);
    try {
      const at = await run(changed('  " changed'), 'failed');
      expect(await reasonOf(at.run.ID)).toBe(
        `The branch main of ${REPOSITORY} has no .ecf/manifest.yaml. It names the package of the repository.`,
      );
    } finally {
      git.revisions.set(BASE, baseFiles);
    }
    // A system whose role is not the one the step deploys to.
    setDeploymentTarget('SBX', { role: 'development', system: portOf('SBX', sandbox) });
    const wrong = await run(changed('  " changed'), 'failed');
    expect(await reasonOf(wrong.run.ID)).toBe(
      'The SAP system SBX has the role development; the step deploys to a sandbox.',
    );
    expect(sandbox.changes).toEqual([]);
  });
});

describe('a sandbox that ECF restores after the check (COD-07, DEP-10)', () => {
  const ORDER = 'CLAS ZCL_ORDER';
  const sourceOf = (system: FakeSystem, key: string) =>
    system.objects.get(key)?.active?.get('main');

  it('holds after a passed check what it held before, and the run keeps the result', async () => {
    const before = sourceOf(sandbox, ORDER);
    const at = await run(changed('  " changed', NEW_CLASS), 'awaiting-decision', {
      template: 'restored',
    });
    expect(sandbox.objects.has('CLAS ZCL_NEW')).toBe(false);
    expect(sourceOf(sandbox, ORDER)).toBe(before);
    const [record] = await kept(at.run.ID);
    expect(record).toMatchObject({ commit: commitOf(1), base: BASE, outcome: 'passed' });
    expect(record.restore).toEqual({
      to: BASE,
      outcome: 'restored',
      objects: [
        { object: 'CLAS ZCL_ORDER', package: '$ORDERS', result: 'changed' },
        { object: 'CLAS ZCL_NEW', package: '$ORDERS', result: 'deleted' },
      ],
      problems: [],
    });
    expect(
      await rows(
        `SELECT commit, base, outcome, checks, restores FROM ecf_Deployments WHERE run_ID = '${at.run.ID}' ORDER BY endedAt`,
      ),
    ).toEqual([
      { commit: commitOf(1), base: BASE, outcome: 'deployed', checks: 'passed', restores: false },
      { commit: BASE, base: commitOf(1), outcome: 'deployed', checks: 'none', restores: true },
    ]);
    // The sandbox holds nothing of the run, so nothing is reserved for it.
    expect(
      await rows(`SELECT name FROM ecf_DeployedObjects WHERE run_ID = '${at.run.ID}'`),
    ).toEqual([]);
    expect(git.checks[0]?.summary).toContain(
      `The sandbox was brought back to commit \`${BASE.slice(0, 10)}\` after the check: 2 objects.`,
    );
  });

  it('is restored after a check that blocks as well, and the next commit starts from the same state', async () => {
    const before = sourceOf(sandbox, ORDER);
    const at = await run(changed('  SYNTAX ERROR.', NEW_CLASS), 'awaiting-change', {
      template: 'restored',
    });
    expect(sourceOf(sandbox, ORDER)).toBe(before);
    expect(sandbox.objects.has('CLAS ZCL_NEW')).toBe(false);
    expect((await kept(at.run.ID))[0]).toMatchObject({ outcome: 'blocked' });

    git.push(at.number, commitOf(2), changed('  " repaired'));
    await readPullRequests(git);
    await runOf(at.item, 'awaiting-decision');
    const second = (await kept(at.run.ID))[1];
    // Compared with what the sandbox holds again, not with the commit checked before.
    expect(second).toMatchObject({ commit: commitOf(2), base: BASE, outcome: 'passed' });
    expect(second.objects).toEqual([
      { object: 'CLAS ZCL_ORDER', package: '$ORDERS', result: 'changed' },
    ]);
    expect(sourceOf(sandbox, ORDER)).toBe(before);
  });

  it('is free for the next run: two open runs may change the same object', async () => {
    const first = await run(changed('  " of the first run'), 'awaiting-decision', {
      template: 'restored',
    });
    const second = await run(changed('  " of the second run'), 'awaiting-decision', {
      template: 'restored',
    });
    expect((await kept(first.run.ID))[0]).toMatchObject({ outcome: 'passed' });
    expect((await kept(second.run.ID))[0]).toMatchObject({ outcome: 'passed' });
  });

  it('fails the step when it cannot be restored, says what is left, and keeps that reserved', async () => {
    sandbox.undeletable.add('CLAS ZCL_NEW');
    const at = await run(changed('  " changed', NEW_CLASS), 'failed', { template: 'restored' });
    const reason = await until(async () => {
      const found = await reasonOf(at.run.ID);
      return typeof found === 'string' && found.includes('could not be brought back') && found;
    }, 'the reason of the failed restore');
    expect(reason).toContain(
      `The sandbox SBX could not be brought back to commit ${BASE.slice(0, 10)} after the check:`,
    );
    expect(reason).toContain('ZCL_NEW');
    const [record] = await kept(at.run.ID);
    // The result of the check itself is kept and shown.
    expect(record).toMatchObject({ outcome: 'passed' });
    expect(record.restore).toMatchObject({ to: BASE, outcome: 'failed' });
    expect(git.checks[0]?.summary).toContain('**The sandbox could not be brought back to commit');
    expect(sandbox.objects.has('CLAS ZCL_NEW')).toBe(true);
    expect(
      await rows(
        `SELECT name FROM ecf_DeployedObjects WHERE run_ID = '${at.run.ID}' ORDER BY name`,
      ),
    ).toEqual([{ name: 'ZCL_NEW' }, { name: 'ZCL_ORDER' }]);

    // Once the system lets go, a person lets the step run again, and the sandbox is restored.
    sandbox.undeletable.clear();
    await POST(`${RUNS}/Runs(${at.run.ID})/retry`, {}, as('developer'));
    await runOf(at.item, 'awaiting-decision');
    expect(sandbox.objects.has('CLAS ZCL_NEW')).toBe(false);
    expect(
      await rows(`SELECT name FROM ecf_DeployedObjects WHERE run_ID = '${at.run.ID}'`),
    ).toEqual([]);
  });

  it('is refused in a template for a step that does not check in a sandbox', async () => {
    templates.put('odd', template(`${DEVELOPMENT}\n        restore: keep`, 'odd'));
    const { data } = await POST(
      '/odata/v4/template/check',
      { template: 'odd' },
      { ...as('process-admin'), validateStatus: () => true },
    );
    expect(JSON.stringify(data)).toContain('restore is for checks in a sandbox');
  });
});

describe('a deployment whose step is told to stop', () => {
  /** The executor, with the signal of the step it carries out. */
  class Watched extends SystemCheckExecutor {
    signal: AbortSignal | undefined;
    override execute(request: StepRequest): Promise<StepResult> {
      this.signal = request.signal;
      return super.execute(request);
    }
  }

  it('takes back what it wrote and brings the sandbox back, although the run is cancelled', async () => {
    const runs = (cds.env as unknown as { ecf: { runs: Record<string, unknown> } }).ecf.runs;
    runs.heartbeatSeconds = 0.1;
    const watched = new Watched();
    setStepExecutor('check', watched);
    const before = sandbox.objects.get('CLAS ZCL_ORDER')?.active?.get('main');
    // The system takes its time with the change of the class: the run is cancelled meanwhile,
    // and the write returns once the step was told to stop.
    let written!: () => void;
    const writing = new Promise<void>((resolve) => {
      written = resolve;
    });
    const writePart = sandbox.writePart.bind(sandbox);
    sandbox.writePart = async (object, part, options) => {
      const outcome = await writePart(object, part, options);
      if (watched.signal?.aborted === false) {
        written();
        await new Promise((resolve) =>
          watched.signal?.addEventListener('abort', resolve, { once: true }),
        );
      }
      return outcome;
    };
    try {
      const at = await run(changed('  " changed', NEW_CLASS), 'awaiting-step', {
        template: 'restored',
      });
      await writing;
      // By now the new class is created and the old one written, and nothing is active.
      expect(sandbox.objects.has('CLAS ZCL_NEW')).toBe(true);
      await POST(`${RUNS}/Runs(${at.run.ID})/cancel`, {}, as('developer'));
      await runOf(at.item, 'stopped');

      // The step goes on to take back what it wrote, and keeps its record.
      const deployments = await until(async () => {
        const found = await rows(
          `SELECT outcome, restores, report FROM ecf_Deployments WHERE run_ID = '${at.run.ID}' ORDER BY endedAt`,
        );
        return found.length === 2 && found;
      }, 'the record of the deployment that was stopped');
      expect(deployments.map((row) => `${row.outcome} ${row.restores}`)).toEqual([
        'failed false',
        'unchanged true',
      ]);
      const report = JSON.parse(deployments[0]?.report as string);
      expect(report.problems).toEqual([
        'The deployment was stopped: the step was cancelled, or its time was over. What it had written was taken back as far as the objects say.',
      ]);
      expect(report.objects.map((object: { result: string }) => object.result).sort()).toEqual([
        'restored',
        'withdrawn',
      ]);
      // The sandbox holds what it held, with nothing left that is not active.
      expect(sandbox.objects.has('CLAS ZCL_NEW')).toBe(false);
      expect(sandbox.objects.get('CLAS ZCL_ORDER')?.active?.get('main')).toBe(before);
      expect(await sandbox.inactive()).toEqual([]);
      expect(sandbox.changes).toEqual([
        'create CLAS ZCL_NEW',
        'write CLAS ZCL_ORDER main checked',
        // What was created goes first, then what was changed is written back.
        'delete CLAS ZCL_NEW',
        'write CLAS ZCL_ORDER main',
        'activate CLAS ZCL_ORDER',
      ]);
      expect((await kept(at.run.ID))[0]?.restore).toMatchObject({ outcome: 'restored' });
    } finally {
      delete runs.heartbeatSeconds;
    }
  });
});

describe('what ECF keeps of a deployment that did not end well', () => {
  it('keeps the record when the sandbox cannot be brought back because git does not answer', async () => {
    const at = await run(changed('  " changed'), 'awaiting-decision', { template: 'restored' });
    // The commit the sandbox is to go back to is one git does not give any more.
    const lost = 'c'.repeat(40);
    await sql(
      `UPDATE ecf_Deployments SET base = '${lost}' WHERE run_ID = '${at.run.ID}' AND restores = false`,
    );
    git.push(at.number, commitOf(2), changed('  " changed again'));
    await readPullRequests(git);
    const reason = await until(async () => {
      const found = await reasonOf(at.run.ID);
      return typeof found === 'string' && found.includes('could not be brought back') && found;
    }, 'the reason of the failed restore');
    expect(reason).toBe(
      `The sandbox SBX could not be brought back to commit ${lost.slice(0, 10)} after the check: The sandbox could not be brought back: There is no commit ${lost}.`,
    );
    // The deployment happened, and ECF knows it: its record is kept, and what the sandbox
    // holds of the run stays reserved for it.
    const records = await kept(at.run.ID);
    expect(records).toHaveLength(2);
    expect(records[1]).toMatchObject({ commit: commitOf(2), deployment: 'deployed' });
    expect(records[1].restore).toMatchObject({ to: lost, outcome: 'failed' });
    expect(
      await rows(`SELECT name, commit FROM ecf_DeployedObjects WHERE run_ID = '${at.run.ID}'`),
    ).toEqual([{ name: 'ZCL_ORDER', commit: commitOf(2) }]);
  });

  it('notes what a deployment left active that failed after its activation', async () => {
    const at = await run(changed('  " changed', NEW_CLASS), 'awaiting-decision');
    // The next commit drops the new class, and the system refuses to delete it: by then the
    // change of the other class is active, and nothing is taken back.
    sandbox.undeletable.add('CLAS ZCL_NEW');
    git.push(at.number, commitOf(2), changed('  " changed again'));
    await readPullRequests(git);
    await until(async () => (await kept(at.run.ID)).length === 2, 'the second deployment');
    const [, second] = await kept(at.run.ID);
    expect(second).toMatchObject({ commit: commitOf(2), deployment: 'failed' });
    expect(second.objects).toEqual([
      { object: 'CLAS ZCL_ORDER', package: '$ORDERS', result: 'changed' },
      { object: 'CLAS ZCL_NEW', package: '$ORDERS', result: 'failed' },
    ]);
    expect(
      await until(async () => {
        const found = await rows(
          `SELECT name, commit FROM ecf_DeployedObjects WHERE run_ID = '${at.run.ID}' ORDER BY name`,
        );
        return found.some((row) => row.commit === commitOf(2)) && found;
      }, 'the note of what the system holds'),
    ).toEqual([
      // Not deleted: the system holds it as the commit before had it.
      { name: 'ZCL_NEW', commit: commitOf(1) },
      { name: 'ZCL_ORDER', commit: commitOf(2) },
    ]);
    await runOf(at.item, 'awaiting-change');
  });
});

describe('where the objects of a change go', () => {
  const PAYROLL = {
    'src/zhr_payroll/zcl_payroll.clas.xml': classXml('ZCL_PAYROLL', 'Payroll'),
    'src/zhr_payroll/zcl_payroll.clas.abap':
      'CLASS zcl_payroll DEFINITION PUBLIC.\nENDCLASS.\nCLASS zcl_payroll IMPLEMENTATION.\n  " taken over\nENDCLASS.\n',
  };
  /** A class of another project, in a package of its own. */
  const foreign = () => {
    sandbox.seed({
      type: 'CLAS',
      name: 'ZCL_PAYROLL',
      package: 'ZHR_PAYROLL',
      description: 'Payroll',
      definition: {
        kind: 'source',
        layout: 'kept',
        parts: [{ part: 'main', source: 'CLASS zcl_payroll DEFINITION PUBLIC.\nENDCLASS.\n' }],
      },
    });
  };

  it('is read from the protected branch: a change cannot send its objects to another package', async () => {
    foreign();
    // The change says that a folder names its package, and puts a class into a folder with
    // the name of a package of another project.
    const at = await run(
      { ...changed('  " changed'), '.abapgit.xml': settings('FULL'), ...PAYROLL },
      'failed',
    );
    // Read by the settings of the protected branch, the folder is one below the root.
    expect(await reasonOf(at.run.ID)).toBe(
      'The deployment to SBX was refused before anything was written: CLAS ZCL_PAYROLL is in the package ZHR_PAYROLL in the system, and in $ORDERS_ZHR_PAYROLL in the files.',
    );
    expect(sandbox.changes).toEqual([]);
    expect(sandbox.objects.get('CLAS ZCL_PAYROLL')?.active?.get('main')).not.toContain(
      'taken over',
    );
  });

  it('is a package of the project only, where a folder names its package', async () => {
    foreign();
    // The repository itself has the folder logic in which a folder names any package.
    git.revisions.set(BASE, { ...baseFiles, '.abapgit.xml': settings('FULL') });
    try {
      const at = await run(
        { ...changed('  " changed'), '.abapgit.xml': settings('FULL'), ...PAYROLL },
        'awaiting-change',
      );
      const [record] = await kept(at.run.ID);
      expect(record).toMatchObject({ deployment: 'refused', outcome: 'blocked' });
      expect(record.findings.map((finding: { message: string }) => finding.message)).toEqual([
        'src/zhr_payroll/zcl_payroll.clas.xml: The folder "zhr_payroll" stands for the package ZHR_PAYROLL, which is not a package of $ORDERS by its name. The manifest of the repository has to name the folder with its package before objects in it are deployed.',
      ]);
      expect(sandbox.changes).toEqual([]);
    } finally {
      git.revisions.set(BASE, baseFiles);
    }
  });

  it('cannot be read without the settings of abapGit on the protected branch', async () => {
    const without = { ...baseFiles };
    delete without['.abapgit.xml'];
    git.revisions.set(BASE, without);
    try {
      const at = await run(changed('  " changed'), 'failed');
      expect(await reasonOf(at.run.ID)).toBe(
        `The branch main of ${REPOSITORY} has no .abapgit.xml. It says where the objects of the repository are; a change cannot bring its own.`,
      );
      expect(sandbox.changes).toEqual([]);
    } finally {
      git.revisions.set(BASE, baseFiles);
    }
  });
});

describe('a system check in the development system', () => {
  it('refuses to write over a version of an object the change did not start from', async () => {
    const development = await systemWith('ZORDERS');
    setDeploymentTarget('DEV', { role: 'development', system: portOf('DEV', development) });
    // Another change was deployed since the branch of this one started, and its run is over:
    // nothing of ECF's own records stands in the way.
    const others = source('  " of another change');
    development.objects.get('CLAS ZCL_ORDER')?.active?.set('main', others);
    const at = await run(changed('  " changed'), 'failed', { template: 'to-development' });
    expect(await reasonOf(at.run.ID)).toBe(
      'The deployment to DEV was refused before anything was written: The system holds CLAS ZCL_ORDER in a version that is neither the one this change started from nor the one it brings, and the deployment would write over it. If another change was deployed since the branch started, update the branch from its target and have the change approved again. If the object was changed in the system directly, bring that version into git first, or take what was done there over into the change.',
    );
    expect(development.changes).toEqual([]);
    expect(development.objects.get('CLAS ZCL_ORDER')?.active?.get('main')).toBe(others);
    expect((await kept(at.run.ID))[0]).toMatchObject({ deployment: 'refused' });

    // The target took the other change in, and the branch was brought up to date from it:
    // the system holds what the branch now started from, and the change is deployed.
    const target = commitOf(7);
    git.revisions.set(target, changed('  " of another change'));
    git.mergeBases.set(commitOf(2), target);
    git.push(at.number, commitOf(2), changed('  " of another change\n  " changed'));
    await readPullRequests(git);
    await POST(`${RUNS}/Runs(${at.run.ID})/retry`, {}, as('developer'));
    await runOf(at.item, 'awaiting-decision');
    expect((await kept(at.run.ID)).at(-1)).toMatchObject({
      commit: commitOf(2),
      deployment: 'deployed',
    });
    expect(development.objects.get('CLAS ZCL_ORDER')?.active?.get('main')).toContain(
      '" of another change\n  " changed',
    );
  });

  it('does not look at a sandbox this way: ECF brings it to the commit and back whatever it holds', async () => {
    sandbox.objects.get('CLAS ZCL_ORDER')?.active?.set('main', source('  " tried out by hand'));
    const at = await run(changed('  " changed'), 'awaiting-decision');
    expect((await kept(at.run.ID))[0]).toMatchObject({ deployment: 'deployed' });
  });

  it('creates no transport request for a commit that changes no object of the system', async () => {
    const development = await systemWith('ZORDERS');
    development.recording.add('ZORDERS');
    setDeploymentTarget('DEV', { role: 'development', system: portOf('DEV', development) });
    const at = await run(
      { ...baseFiles, 'README.md': 'How the orders work.' },
      'awaiting-decision',
      {
        template: 'to-development',
      },
    );
    expect((await kept(at.run.ID))[0]).toMatchObject({ deployment: 'unchanged', transport: null });
    expect(development.requests.size).toBe(0);
    expect(
      await rows(`SELECT request FROM ecf_WorkItemTransports WHERE workItem = '${at.item.id}'`),
    ).toEqual([]);
  });

  it('deploys only while the work item allows it (DEP-08)', async () => {
    const at = await run(changed('  " changed'), 'failed', {
      template: 'to-development',
      itemStatus: 'CIPREQUNO',
    });
    expect(await reasonOf(at.run.ID)).toBe(
      'The work item is in the status CIPREQUNO, which does not allow the deployment. Allowed: CIPREQUINP.',
    );
  });

  it('creates the transport request of the work item where the package records changes, and keeps it', async () => {
    const development = await systemWith('ZORDERS');
    development.recording.add('ZORDERS');
    setDeploymentTarget('DEV', { role: 'development', system: portOf('DEV', development) });
    const at = await run(changed('  " changed'), 'awaiting-decision', {
      template: 'to-development',
    });
    const [record] = await kept(at.run.ID);
    expect(record).toMatchObject({ system: 'DEV', rootPackage: 'ZORDERS', outcome: 'passed' });
    expect(record.transport).toMatch(/^REQ\d+$/);
    expect(development.requests.get(record.transport)?.description).toBe(
      `${at.item.displayId} Total of an order`,
    );
    expect(
      await rows(
        `SELECT system, request, source FROM ecf_WorkItemTransports WHERE workItem = '${at.item.id}'`,
      ),
    ).toEqual([{ system: 'DEV', request: record.transport, source: 'ecf' }]);

    // The next commit of the run goes into the same request.
    git.push(at.number, commitOf(2), changed('  " changed again'));
    await readPullRequests(git);
    await until(async () => (await kept(at.run.ID)).length === 2, 'a second deployment');
    // The deployment is through when it has noted what the system holds of the run.
    await until(
      async () =>
        (
          await rows(
            `SELECT name FROM ecf_DeployedObjects WHERE run_ID = '${at.run.ID}' AND commit = '${commitOf(2)}'`,
          )
        ).length === 1,
      'the note of the second deployment',
    );
    expect((await kept(at.run.ID))[1].transport).toBe(record.transport);
    expect(development.requests.size).toBe(1);
    // The step reports its check after the deployment. Wait for the run to rest, so that the
    // report does not arrive in the test that follows.
    await runOf(at.item, 'awaiting-decision');
  });

  it('sets the feature of the run to in implementation once its code is on a transport request', async () => {
    const development = await systemWith('ZORDERS');
    development.recording.add('ZORDERS');
    setDeploymentTarget('DEV', { role: 'development', system: portOf('DEV', development) });
    const at = await run(changed('  " changed'), 'awaiting-decision', {
      template: 'to-development',
    });
    // The run works for a feature, in the status Cloud ALM gives a new one.
    const feature = '00000000-0000-4000-9200-000000000001';
    port.features.set(feature, {
      id: feature,
      displayId: '6-200',
      title: 'Total of an order',
      status: 'CREATED',
      tasks: [at.item.id],
      marker: null,
      links: [],
    });
    await sql(
      `INSERT INTO ecf_RunFeatures (run_ID, feature, displayId, title, origin, setAt, setBy) VALUES ('${at.run.ID}', '${feature}', '6-200', 'Total of an order', 'taken', now(), 'run-engine')`,
    );
    git.push(at.number, commitOf(2), changed('  " changed again'));
    await readPullRequests(git);
    await until(
      async () => port.features.get(feature)?.status === 'IN_REALIZATION',
      'the feature in implementation',
    );
    // ECF notes when it set the status, right after Cloud ALM took it.
    await until(
      async () =>
        (
          await rows(
            `SELECT implementationAt FROM ecf_RunFeatures WHERE run_ID = '${at.run.ID}' AND implementationAt IS NOT NULL`,
          )
        ).length === 1,
      'the note that the feature is in implementation',
    );
    await until(
      async () =>
        (
          await rows(
            `SELECT name FROM ecf_DeployedObjects WHERE run_ID = '${at.run.ID}' AND commit = '${commitOf(2)}'`,
          )
        ).length === 1,
      'the note of the second deployment',
    );
  });

  it('leaves the feature as it is after a deployment that needs no transport request', async () => {
    const feature = '00000000-0000-4000-9200-000000000002';
    const at = await run(changed('  " changed'), 'awaiting-decision');
    port.features.set(feature, {
      id: feature,
      displayId: '6-201',
      title: 'Total of an order',
      status: 'CREATED',
      tasks: [at.item.id],
      marker: null,
      links: [],
    });
    await sql(
      `INSERT INTO ecf_RunFeatures (run_ID, feature, displayId, title, origin, setAt, setBy) VALUES ('${at.run.ID}', '${feature}', '6-201', 'Total of an order', 'taken', now(), 'run-engine')`,
    );
    git.push(at.number, commitOf(2), changed('  " changed again'));
    await readPullRequests(git);
    await until(async () => (await kept(at.run.ID)).length === 2, 'a second deployment');
    await until(
      async () =>
        (
          await rows(
            `SELECT name FROM ecf_DeployedObjects WHERE run_ID = '${at.run.ID}' AND commit = '${commitOf(2)}'`,
          )
        ).length === 1,
      'the note of the second deployment',
    );
    expect(port.features.get(feature)?.status).toBe('CREATED');
    // The step reports its check after the deployment. Wait for the run to rest, so that the
    // report does not arrive in the test that follows.
    await runOf(at.item, 'awaiting-decision');
  });

  it('deploys the commit people approved and merged, after the approval, on a transport request', async () => {
    const development = await systemWith('ZORDERS');
    development.recording.add('ZORDERS');
    setDeploymentTarget('DEV', { role: 'development', system: portOf('DEV', development) });
    // No "unapproved: allow": the approval lies before the development system (D34).
    const at = await run(changed('  " changed'), 'awaiting-decision', {
      template: 'deliver-after-approval',
    });
    expect(at.run.stage).toBe('approval');
    expect(await kept(at.run.ID)).toHaveLength(1);
    expect(development.requests.size).toBe(0);
    const feature = '00000000-0000-4000-9200-000000000003';
    port.features.set(feature, {
      id: feature,
      displayId: '6-202',
      title: 'Total of an order',
      status: 'CREATED',
      tasks: [at.item.id],
      marker: null,
      links: [],
    });
    await sql(
      `INSERT INTO ecf_RunFeatures (run_ID, feature, displayId, title, origin, setAt, setBy) VALUES ('${at.run.ID}', '${feature}', '6-202', 'Total of an order', 'taken', now(), 'run-engine')`,
    );

    // A person with the role approves the commit and merges.
    await POST(
      `${ADMIN}/mapGitAccount`,
      { accountId: '101', login: 'reviewer', person: 'reviewer', roles: ['Reviewer'] },
      as('system-admin'),
    );
    const pull = git.pulls.get(at.number);
    git.reviews.set(at.number, [
      {
        id: 'r1',
        by: { id: '101', login: 'reviewer', kind: 'person' },
        state: 'approved',
        commit: commitOf(1),
        at: '2026-12-08T12:00:00Z',
      },
    ]);
    git.pulls.set(at.number, {
      ...(pull as NonNullable<typeof pull>),
      state: 'merged',
      mergedAt: '2026-12-08T12:05:00Z',
    });
    expect(await readPullRequests(git)).toMatchObject({ decided: 1 });
    await runOf(at.item, 'completed');

    // The approved commit went to the development system, against where its branch started.
    const [, delivered] = await kept(at.run.ID);
    expect(delivered).toMatchObject({
      system: 'DEV',
      role: 'development',
      rootPackage: 'ZORDERS',
      commit: commitOf(1),
      base: BASE,
      deployment: 'deployed',
      outcome: 'passed',
    });
    expect(delivered.transport).toMatch(/^REQ\d+$/);
    expect(development.requests.size).toBe(1);
    // The pull request is set aside with what its change was against; the check is on its commit.
    expect(
      await rows(`SELECT number FROM ecf_RunPullRequests WHERE run_ID = '${at.run.ID}'`),
    ).toEqual([]);
    expect(
      await rows(
        `SELECT number, stage, commit, baseCommit FROM ecf_RunPullRequestsPast WHERE run_ID = '${at.run.ID}'`,
      ),
    ).toEqual([{ number: at.number, stage: 'approval', commit: commitOf(1), basecommit: BASE }]);
    expect(
      git.checks.filter((check) => check.name === SYSTEM_CHECK_NAME).map((check) => check.commit),
    ).toEqual([commitOf(1)]);
    // Its code is on a transport request now: the feature is in implementation.
    expect(port.features.get(feature)?.status).toBe('IN_REALIZATION');
  });

  /** Approves the pull request of a run at the commit it has, and merges it. */
  const approveAndMerge = async (number: number, commit: string, mergeCommit: string) => {
    await POST(
      `${ADMIN}/mapGitAccount`,
      { accountId: '101', login: 'reviewer', person: 'reviewer', roles: ['Reviewer'] },
      as('system-admin'),
    );
    git.reviews.set(number, [
      {
        id: `r${number}`,
        by: { id: '101', login: 'reviewer', kind: 'person' },
        state: 'approved',
        commit,
        at: '2026-12-08T12:00:00Z',
      },
    ]);
    git.pulls.set(number, {
      ...(git.pulls.get(number) as NonNullable<ReturnType<typeof git.pulls.get>>),
      state: 'merged',
      mergedAt: '2026-12-08T12:05:00Z',
      mergeCommit,
    });
    expect(await readPullRequests(git)).toMatchObject({ decided: 1 });
  };
  const OLD = '  " as it was';
  const deployed = async (id: string) =>
    await rows(
      `SELECT commit, base, approvedCommit, outcome FROM ecf_Deployments WHERE run_ID = '${id}' AND system = 'DEV' ORDER BY endedAt`,
    );

  it('deploys a merged change as the target branch holds it, when another change to the object was deployed since', async () => {
    const development = await systemWith('ZORDERS');
    setDeploymentTarget('DEV', { role: 'development', system: portOf('DEV', development) });
    const merged = commitOf(8);
    git.revisions.set(merged, changed(`  " mine\n${OLD}\n  " theirs`));
    const at = await run(changed(`  " mine\n${OLD}`), 'awaiting-decision', {
      template: 'deliver-after-approval',
    });
    // The other change was deployed after the branch of this one started.
    development.objects.get('CLAS ZCL_ORDER')?.active?.set('main', source(`${OLD}\n  " theirs`));
    await approveAndMerge(at.number, commitOf(1), merged);
    await runOf(at.item, 'completed');

    // Nobody's change is lost, and the record says what was approved and what was deployed.
    expect(development.objects.get('CLAS ZCL_ORDER')?.active?.get('main')).toBe(
      source(`  " mine\n${OLD}\n  " theirs`),
    );
    const record = (await kept(at.run.ID)).at(-1);
    expect(record).toMatchObject({
      commit: commitOf(1),
      deployedCommit: merged,
      base: BASE,
      deployment: 'deployed',
      outcome: 'passed',
    });
    expect(record.notes).toEqual([
      `Another change to the same objects was deployed since the branch of this one started. ECF deployed them as commit ${merged.slice(0, 10)} of main holds them, with both changes. It brings nothing into the system but the approved change.`,
    ]);
    expect(await deployed(at.run.ID)).toEqual([
      { commit: merged, base: BASE, approvedcommit: commitOf(1), outcome: 'deployed' },
    ]);
    expect(
      await rows(
        `SELECT commit FROM ecf_DeployedObjects WHERE run_ID = '${at.run.ID}' AND system = 'DEV'`,
      ),
    ).toEqual([{ commit: merged }]);
    // The check stands on the commit of the pull request, where people look for it.
    expect(
      git.checks.filter((check) => check.name === SYSTEM_CHECK_NAME).map((check) => check.commit),
    ).toEqual([commitOf(1)]);
  });

  it('does not take the other change out again when the step is repeated', async () => {
    const development = await systemWith('ZORDERS');
    setDeploymentTarget('DEV', { role: 'development', system: portOf('DEV', development) });
    const merged = commitOf(8);
    const both = source(`  " mine\n${OLD}\n  " theirs`);
    git.revisions.set(merged, { ...baseFiles, [CLASS]: both });
    const at = await run(changed(`  " mine\n${OLD}`), 'awaiting-decision', {
      template: 'deliver-after-approval',
    });
    development.objects.get('CLAS ZCL_ORDER')?.active?.set('main', source(`${OLD}\n  " theirs`));
    // The deployment is made and kept, and the report to the git provider fails: the step
    // fails with the system changed already.
    git.checkFailure = new Error('The provider did not answer.');
    await approveAndMerge(at.number, commitOf(1), merged);
    await runOf(at.item, 'failed');
    expect(development.objects.get('CLAS ZCL_ORDER')?.active?.get('main')).toBe(both);

    await POST(`${RUNS}/Runs(${at.run.ID})/retry`, {}, as('developer'));
    await runOf(at.item, 'completed');
    expect(development.objects.get('CLAS ZCL_ORDER')?.active?.get('main')).toBe(both);
    expect(await deployed(at.run.ID)).toEqual([
      { commit: merged, base: BASE, approvedcommit: commitOf(1), outcome: 'deployed' },
      { commit: merged, base: BASE, approvedcommit: commitOf(1), outcome: 'unchanged' },
    ]);
  });

  it('waits for the other change when that is merged and not deployed, and goes on after it', async () => {
    const development = await systemWith('ZORDERS');
    setDeploymentTarget('DEV', { role: 'development', system: portOf('DEV', development) });
    const merged = commitOf(8);
    git.revisions.set(merged, changed(`  " mine\n${OLD}\n  " theirs\n  " unapproved`));
    const at = await run(changed(`  " mine\n${OLD}`), 'awaiting-decision', {
      template: 'deliver-after-approval',
    });
    const before = source(`${OLD}\n  " theirs`);
    development.objects.get('CLAS ZCL_ORDER')?.active?.set('main', before);
    await approveAndMerge(at.number, commitOf(1), merged);
    await runOf(at.item, 'failed');
    // Not written: the branch holds a line that neither the system has nor anybody approved
    // for this run.
    expect(await reasonOf(at.run.ID)).toBe(
      'The deployment to DEV was refused before anything was written: The system holds CLAS ZCL_ORDER in a version that is neither the one this change started from nor the one it brings, and the deployment would write over it. The pull request is merged, and main holds no version of these objects that would bring this change alone into the system. If another merged change to them waits for its deployment, let that one be deployed first. If an object was changed in the system directly, bring that version to main. Then run the step again.',
    );
    expect(development.objects.get('CLAS ZCL_ORDER')?.active?.get('main')).toBe(before);

    // The change with that line is deployed by its own run: now this one goes in. The branch
    // tells, also when the commit of the merge does not fit.
    const head = commitOf(9);
    git.revisions.set(head, changed(`  " mine\n${OLD}\n  " theirs\n  " unapproved\n  " later`));
    git.branches.set('main', head);
    try {
      development.objects
        .get('CLAS ZCL_ORDER')
        ?.active?.set('main', source(`${OLD}\n  " theirs\n  " unapproved\n  " later`));
      await POST(`${RUNS}/Runs(${at.run.ID})/retry`, {}, as('developer'));
      await runOf(at.item, 'completed');
    } finally {
      git.branches.delete('main');
    }
    expect((await deployed(at.run.ID)).at(-1)).toMatchObject({ commit: head, outcome: 'deployed' });
  });

  it('takes the request a developer names when the template leaves its creation to Cloud ALM', async () => {
    const development = await systemWith('ZORDERS');
    development.recording.add('ZORDERS');
    development.open('DEVK900001', 'CALM');
    setDeploymentTarget('DEV', { role: 'development', system: portOf('DEV', development) });
    const at = await run(changed('  " changed'), 'failed', { template: 'from-cloud-alm' });
    expect(await reasonOf(at.run.ID)).toBe(
      'The package ZORDERS records changes in transport requests, and the template takes the request from Cloud ALM. Create it for the feature in Cloud ALM, and name it for the run.',
    );
    expect(development.requests.size).toBe(1);

    await POST(
      `${RUNS}/Runs(${at.run.ID})/nameTransport`,
      { request: 'devk900001' },
      as('developer'),
    );
    await POST(`${RUNS}/Runs(${at.run.ID})/retry`, {}, as('developer'));
    await runOf(at.item, 'awaiting-decision');
    expect((await kept(at.run.ID))[0]).toMatchObject({
      transport: 'DEVK900001',
      outcome: 'passed',
    });
    expect(development.held.get('CLAS ZCL_ORDER')).toBe('DEVK900001');
  });

  it('asks the system before it notes a request a developer names: one it does not have, or a released one, is refused', async () => {
    const development = await systemWith('ZORDERS');
    development.recording.add('ZORDERS');
    development.open('DEVK900001', 'CALM');
    development.open('DEVK900002', 'CALM');
    const released = development.requests.get('DEVK900002');
    if (released) released.released = true;
    setDeploymentTarget('DEV', { role: 'development', system: portOf('DEV', development) });
    const at = await run(changed('  " changed'), 'failed', { template: 'from-cloud-alm' });
    const name = async (request: string) => {
      try {
        await POST(`${RUNS}/Runs(${at.run.ID})/nameTransport`, { request }, as('developer'));
        return 'noted';
      } catch (error) {
        const { response } = error as {
          response: { status: number; data: { error: { message: string } } };
        };
        return `${response.status} ${response.data.error.message}`;
      }
    };
    const noted = async () =>
      (
        await sql(
          `SELECT request FROM ecf_WorkItemTransports WHERE workItem = '${at.item.id}' AND system = 'DEV'`,
        )
      ).rows.map((row) => row.request);

    // A slip of the keyboard, and a request that takes no more changes.
    expect(await name('DEVK900009')).toBe('409 DEV has no transport request DEVK900009.');
    expect(await name('DEVK900002')).toBe(
      '409 The transport request DEVK900002 of DEV is released: it takes no more changes. Name one that is open.',
    );
    expect(await noted()).toEqual([]);

    // A system that does not answer is no answer: nothing is noted, and the person tries again.
    setDeploymentTarget('DEV', {
      role: 'development',
      system: {
        label: 'DEV',
        open: async () => {
          throw new Error('The SAP system DEV could not be reached through ARC-1.');
        },
      },
    });
    expect(await name('DEVK900001')).toBe(
      '502 DEV could not be asked for the transport request DEVK900001, and the request was not noted: The SAP system DEV could not be reached through ARC-1.',
    );
    expect(await noted()).toEqual([]);

    setDeploymentTarget('DEV', { role: 'development', system: portOf('DEV', development) });
    expect(await name('DEVK900001')).toBe('noted');
    expect(await noted()).toEqual(['DEVK900001']);
  });
});

describe('a deployment into the transport request of a checked feature (COD-18, D65)', () => {
  let features = 0;
  /**
   * A feature that was set to tested and whose check has ended: the run that made the check,
   * and what the check covers.
   */
  async function checkedFeature(projectId: string, requests: string[], system = 'DEV') {
    features += 1;
    const run = `00000000-0000-4000-b008-${String(features).padStart(12, '0')}`;
    const feature = `00000000-0000-4000-c008-${String(features).padStart(12, '0')}`;
    const displayId = `6-${features}`;
    await sql(
      `INSERT INTO ecf_Runs (ID, project_ID, kind, workItem, displayId, template, revision_ID, status, stage, round, state, startedBy, startedAt, endedAt, endReason)
       SELECT '${run}', '${projectId}', 'feature', '${feature}', '${displayId}', 'feature-check', ID, 'completed', 'check', 1, '{}', 'transition',
              now() - interval '1 hour', now(), 'completed' FROM ecf_TemplateRevisions LIMIT 1`,
    );
    const check = await beginFeatureCheck({ run, feature, system, requests });
    await endFeatureCheck(check, cds.utils.uuid(), new Date().toISOString());
    return { run, feature, displayId, check };
  }
  const checkOf = async (id: string) =>
    (
      await rows(
        `SELECT outdatedAt, outdatedBy, outdatedRequest, outdatedObjects FROM ecf_FeatureChecks WHERE ID = '${id}'`,
      )
    )[0];
  const warningOf = (response: { headers: Record<string, unknown> }) =>
    typeof response.headers['sap-messages'] === 'string'
      ? (JSON.parse(response.headers['sap-messages']) as { message: string }[]).map(
          (note) => note.message,
        )
      : [];

  it('warns who names the request, takes the name, and marks the checks that cover it as outdated once it has written', async () => {
    const development = await systemWith('ZORDERS');
    development.recording.add('ZORDERS');
    development.open('DEVK900001', 'CALM');
    setDeploymentTarget('DEV', { role: 'development', system: portOf('DEV', development) });
    const at = await run(changed('  " changed'), 'failed', { template: 'from-cloud-alm' });
    // The request holds a class of a feature that was tested, and of the feature the run
    // itself works for. A third feature has another request.
    const other = await checkedFeature(at.projectId, ['DEVK900001']);
    const own = await checkedFeature(at.projectId, ['DEVK900001', 'DEVK900007']);
    const elsewhere = await checkedFeature(at.projectId, ['DEVK900002']);
    await sql(
      `INSERT INTO ecf_RunFeatures (run_ID, feature, displayId, title, origin, setAt, setBy)
       VALUES ('${at.run.ID}', '${own.feature}', '${own.displayId}', 'Orders', 'taken', now(), 'test')`,
    );

    // Naming is accepted, with a warning for each feature whose check the request is part of.
    const named = await POST(
      `${RUNS}/Runs(${at.run.ID})/nameTransport`,
      { request: 'devk900001' },
      as('developer'),
    );
    const warnings = warningOf(named).join(' ');
    for (const feature of [other, own]) {
      expect(warnings).toMatch(
        new RegExp(
          `The request DEVK900001 belongs to the feature ${feature.displayId}, whose check ended on \\d{4}-\\d{2}-\\d{2} \\d{2}:\\d{2} UTC\\. A deployment into it makes that check outdated\\.`,
        ),
      );
    }
    expect(warnings).not.toContain(elsewhere.displayId);
    expect(
      await rows(`SELECT request FROM ecf_WorkItemTransports WHERE workItem = '${at.item.id}'`),
    ).toEqual([{ request: 'DEVK900001' }]);
    // Named is not written: the checks hold until the deployment has put something there.
    expect((await checkOf(other.check)).outdatedat).toBeNull();

    await POST(`${RUNS}/Runs(${at.run.ID})/retry`, {}, as('developer'));
    await runOf(at.item, 'awaiting-decision');
    for (const feature of [other, own]) {
      const row = await checkOf(feature.check);
      expect(row).toMatchObject({ outdatedby: at.run.ID, outdatedrequest: 'DEVK900001' });
      expect(row.outdatedat).not.toBeNull();
      expect(JSON.parse(row.outdatedobjects as string)).toEqual(['CLAS ZCL_ORDER']);
    }
    expect(await checkOf(elsewhere.check)).toMatchObject({ outdatedat: null, outdatedby: null });

    // The run that caused it says so: in the record of its deployment, and where its step ended.
    const [record] = await kept(at.run.ID);
    expect(record).toMatchObject({ transport: 'DEVK900001', outcome: 'passed' });
    const said = (displayId: string) =>
      new RegExp(
        `The request DEVK900001 belongs to the feature ${displayId}, whose check ended on [-0-9: ]+ UTC\\. This deployment wrote into it: that check is outdated, and the feature is to be checked again\\.`,
      );
    expect(record.notes.join(' ')).toMatch(said(other.displayId));
    expect(record.notes.join(' ')).toMatch(said(own.displayId));
    const [step] = await rows(
      `SELECT summary FROM ecf_StepExecutions WHERE run_ID = '${at.run.ID}' AND state = 'succeeded'`,
    );
    expect(step?.summary).toMatch(said(other.displayId));
    expect(
      (
        await rows(
          `SELECT details FROM ecf_AuditEvents WHERE action = 'run.check-outdated' AND subjectId = '${other.run}'`,
        )
      ).map((row) => JSON.parse(row.details as string)),
    ).toEqual([
      {
        feature: other.displayId,
        system: 'DEV',
        request: 'DEVK900001',
        by: at.run.ID,
        stage: 'check',
        objects: 1,
      },
    ]);

    // The feature is checked again: that check saw what the request holds now, and is current.
    // A commit that changes no object of the system writes nothing, and leaves it so.
    const again = await checkedFeature(at.projectId, ['DEVK900001']);
    const before = await checkOf(other.check);
    git.push(at.number, commitOf(2), { ...changed('  " changed'), 'README.md': 'Orders.' });
    await readPullRequests(git);
    await until(async () => (await kept(at.run.ID)).length === 2, 'a second deployment');
    await runOf(at.item, 'awaiting-decision');
    expect((await kept(at.run.ID))[1]).toMatchObject({ deployment: 'unchanged' });
    expect((await checkOf(again.check)).outdatedat).toBeNull();
    // What went outdated stays as it was noted then.
    expect(await checkOf(other.check)).toEqual(before);
  });

  it('marks the check that holds and leaves alone what it replaced, and a check that begins afterwards', async () => {
    const at = await run(changed('  " changed'), 'awaiting-decision');
    const feature = `00000000-0000-4000-c009-000000000001`;
    const runOfCheck = async (minute: number) => {
      const id = cds.utils.uuid();
      await sql(
        `INSERT INTO ecf_Runs (ID, project_ID, kind, workItem, displayId, template, revision_ID, status, stage, round, state, startedBy, startedAt, endedAt, endReason)
         SELECT '${id}', '${at.projectId}', 'feature', '${feature}', '6-900', 'feature-check', ID, 'completed', 'check', 1, '{}', 'transition',
                now() - interval '${60 - minute} minutes', now(), 'completed' FROM ecf_TemplateRevisions LIMIT 1`,
      );
      return id;
    };
    const check = async (minute: number, ended = true) => {
      const id = await beginFeatureCheck({
        run: await runOfCheck(minute),
        feature,
        system: 'DEV',
        requests: ['DEVK900050'],
      });
      if (ended) await endFeatureCheck(id, cds.utils.uuid(), new Date().toISOString());
      return id;
    };
    // The feature was checked twice, and a third check is reading the system right now.
    const first = await check(1);
    const second = await check(2);
    const running = await check(3, false);
    const write = () =>
      outdateChecks({
        system: 'DEV',
        request: 'devk900050',
        by: { run: at.run.ID, stage: 'check' },
        objects: ['CLAS ZCL_ORDER', 'CLAS ZCL_NEW'],
      });
    const outdated = await write();
    // The second is what people go by. The one that runs may have read an object before it
    // was written: it is outdated as well, and says so when it ends.
    expect(outdated.map((entry) => entry.id).sort()).toEqual([second, running].sort());
    expect((await checkOf(first)).outdatedat).toBeNull();
    expect(await checkOf(second)).toMatchObject({ outdatedby: at.run.ID });
    await endFeatureCheck(running, cds.utils.uuid(), new Date().toISOString());
    expect(await checkOf(running)).toMatchObject({ outdatedby: at.run.ID });

    // A check that begins now reads what the request holds now. A second write makes that one
    // outdated, and only that one.
    const later = await check(4);
    expect((await checkOf(later)).outdatedat).toBeNull();
    expect((await write()).map((entry) => entry.id)).toEqual([later]);
    // A write of nothing, and one into a request of another system, concern no check.
    const fresh = await check(5);
    expect(
      await outdateChecks({
        system: 'DEV',
        request: 'DEVK900050',
        by: { run: at.run.ID, stage: 'check' },
        objects: [],
      }),
    ).toEqual([]);
    expect(
      await outdateChecks({
        system: 'SBX',
        request: 'DEVK900050',
        by: { run: at.run.ID, stage: 'check' },
        objects: ['CLAS ZCL_ORDER'],
      }),
    ).toEqual([]);
    expect((await checkOf(fresh)).outdatedat).toBeNull();
  });

  it('does not touch a check for a deployment into a sandbox, whose requests move nothing on', async () => {
    // A sandbox whose package records changes: the deployment goes into a request there too.
    sandbox.recording.add('$ORDERS');
    const at = await run(changed('  " changed'), 'awaiting-decision');
    const [record] = await kept(at.run.ID);
    expect(record).toMatchObject({ system: 'SBX', deployment: 'deployed' });
    expect(record.transport).toMatch(/^REQ\d+$/);
    // A check that names the same number in the sandbox, as unlikely as that is.
    const covered = await checkedFeature(at.projectId, [record.transport], 'SBX');
    git.push(at.number, commitOf(2), changed('  " changed again'));
    await readPullRequests(git);
    await until(async () => (await kept(at.run.ID)).length === 2, 'a second deployment');
    await runOf(at.item, 'awaiting-decision');
    const [, second] = await kept(at.run.ID);
    expect(second).toMatchObject({ deployment: 'deployed', transport: record.transport });
    expect(second.notes.join(' ')).not.toContain('outdated');
    expect((await checkOf(covered.check)).outdatedat).toBeNull();
  });

  it('does not touch a check for a deployment that the system refused before anything was written', async () => {
    const development = await systemWith('ZORDERS');
    development.recording.add('ZORDERS');
    development.open('DEVK900001', 'CALM');
    // Somebody changed the class in the system since the branch started: ECF does not write
    // over it, and nothing goes into the request.
    development.objects.get('CLAS ZCL_ORDER')?.active?.set('main', source('  " changed by hand'));
    setDeploymentTarget('DEV', { role: 'development', system: portOf('DEV', development) });
    const at = await run(changed('  " changed'), 'failed', { template: 'from-cloud-alm' });
    const covered = await checkedFeature(at.projectId, ['DEVK900001']);
    await POST(
      `${RUNS}/Runs(${at.run.ID})/nameTransport`,
      { request: 'DEVK900001' },
      as('developer'),
    );
    await POST(`${RUNS}/Runs(${at.run.ID})/retry`, {}, as('developer'));
    await until(async () => (await kept(at.run.ID)).length === 1, 'the record of the deployment');
    expect((await kept(at.run.ID))[0]).toMatchObject({ deployment: 'refused' });
    expect(development.changes).toEqual([]);
    expect((await checkOf(covered.check)).outdatedat).toBeNull();
  });
});
