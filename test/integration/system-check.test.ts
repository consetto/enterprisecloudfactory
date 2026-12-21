import { type AbapSystemPort, deploy, planDeployment } from '@ecf/abap-deploy';
import { changesBetween, readRepository } from '@ecf/abapgit';
import type { WorkItem } from '@ecf/core';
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
import { readAllProjects } from '../../srv/reading/reader.ts';
import { handleTransitions } from '../../srv/runs/transitions.ts';
import { SYSTEM_CHECK_NAME, SystemCheckExecutor } from '../../srv/systems/system-check.ts';
import { FakeWorkItems } from './fake-work-items.ts';
import { BASE, commitOf, MemoryGit, REPOSITORY } from './memory-git.ts';
import { MemoryTemplates, until } from './stand-ins.ts';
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
  await readAllProjects(port);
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
  await readAllProjects(port);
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

describe('a system check in the development system', () => {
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
});
