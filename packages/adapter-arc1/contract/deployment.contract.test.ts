/**
 * Contract tests: what a deployment of Enterprise Cloud Factory relies on in ARC-1 and in the SAP
 * system behind it, checked against a real system. They WRITE: they create, change and delete
 * three classes named ZCL_ECF_C_* in the package they are given, and leave nothing behind.
 *
 * They run when a system is configured and are skipped otherwise, loudly:
 *
 *   ECF_CONTRACT_ARC1_ENV_FILE=/path/to/file ECF_CONTRACT_ARC1_SYSTEM=A4H \
 *   ECF_CONTRACT_ARC1_PACKAGE='$ECF_T1' npm run test:contract
 *
 * The file sets ECF_ARC1_URL_<SYSTEM> and ECF_ARC1_DEPLOY_KEY_<SYSTEM>. Use a package for tests in
 * a system for tests. Never commit such a file. Run them after every change of the version of
 * ARC-1 (architecture AD-13).
 *
 * With a second package that records changes in transport requests, the cases for those run too,
 * with two more classes:
 *
 *   ECF_CONTRACT_ARC1_TRANSPORT_PACKAGE=ZECF_T1 ECF_CONTRACT_ARC1_TRANSPORT=A4HK900164
 *
 * Without ECF_CONTRACT_ARC1_TRANSPORT they create a transport request and print its number. Give
 * that number to later runs: the request goes on holding the classes after they are deleted, and
 * the system takes them in no other request until it is released. The request is left open.
 */
import { type DeployObject, deploy, type Plan } from '@ecf/abap-deploy';
import { afterAll, describe, expect, it } from 'vitest';
import { Arc1Deployment } from '../src/index.ts';

const envFile = process.env.ECF_CONTRACT_ARC1_ENV_FILE;
if (envFile) process.loadEnvFile(envFile);

const systemName = process.env.ECF_CONTRACT_ARC1_SYSTEM ?? '';
const devclass = process.env.ECF_CONTRACT_ARC1_PACKAGE ?? '';
const url =
  process.env[`ECF_ARC1_DEPLOY_URL_${systemName}`] ?? process.env[`ECF_ARC1_URL_${systemName}`];
const apiKey = process.env[`ECF_ARC1_DEPLOY_KEY_${systemName}`];
const configured = Boolean(systemName && devclass && url && apiKey);
if (!configured) {
  // Where the contract tests are asked for, as before a release, skipping them is a failure.
  if (process.env.ECF_CONTRACT_REQUIRED === '1') {
    throw new Error('ECF_CONTRACT_REQUIRED is set, and no SAP system behind ARC-1 is configured.');
  }
  console.warn(
    'Contract tests of the deployment through ARC-1 are SKIPPED: no system is configured.',
  );
}

const recordingPackage = process.env.ECF_CONTRACT_ARC1_TRANSPORT_PACKAGE ?? '';
const withTransport = configured && recordingPackage !== '';
if (configured && !withTransport) {
  console.warn(
    'Contract tests of the deployment with a transport request are SKIPPED: no package that records changes is configured.',
  );
}

const clas = (name: string, body: string, tests?: string, packageName = devclass): DeployObject => {
  const lower = name.toLowerCase();
  return {
    type: 'CLAS',
    name,
    package: packageName,
    description: 'ECF contract test, safe to delete',
    definition: {
      kind: 'source',
      layout: 'kept',
      parts: [
        {
          part: 'main',
          source: `CLASS ${lower} DEFINITION PUBLIC FINAL CREATE PUBLIC.\n  PUBLIC SECTION.\n    METHODS run RETURNING VALUE(result) TYPE i.\nENDCLASS.\n\nCLASS ${lower} IMPLEMENTATION.\n  METHOD run.\n    ${body}\n  ENDMETHOD.\nENDCLASS.\n`,
        },
        ...(tests === undefined ? [] : [{ part: 'testclasses' as const, source: tests }]),
      ],
    },
  };
};

const BASE = 'ZCL_ECF_C_BASE';
const USER = 'ZCL_ECF_C_USER';
const NEW = 'ZCL_ECF_C_NEW';
const tests = (expected: number) =>
  `CLASS ltc_run DEFINITION FINAL FOR TESTING DURATION SHORT RISK LEVEL HARMLESS.\n  PRIVATE SECTION.\n    METHODS runs FOR TESTING.\nENDCLASS.\n\nCLASS ltc_run IMPLEMENTATION.\n  METHOD runs.\n    cl_abap_unit_assert=>assert_equals( exp = ${expected} act = NEW zcl_ecf_c_base( )->run( ) ).\n  ENDMETHOD.\nENDCLASS.\n`;
const base = clas(BASE, 'result = 7.', tests(7));
const user = clas(USER, 'result = NEW zcl_ecf_c_base( )->run( ).');
const plan = (writes: DeployObject[], deletions: string[] = []): Plan => ({
  writes,
  deletions: deletions.map((name) => ({ type: 'CLAS', name, package: devclass })),
  notes: [],
});

describe.skipIf(!configured)('a deployment through ARC-1 to a real system', () => {
  const system = () =>
    new Arc1Deployment({ url: url as string, apiKey: apiKey as string, label: systemName });
  const run = async (planned: Plan) => {
    const session = await system().open();
    try {
      return await deploy(planned, session);
    } finally {
      await session.close();
    }
  };
  const results = (report: Awaited<ReturnType<typeof run>>) =>
    Object.fromEntries(report.objects.map((object) => [object.name, object.result]));

  afterAll(async () => {
    if (!configured) return;
    // Whatever a failed test left behind.
    const session = await system().open();
    for (const name of [USER, NEW, BASE]) {
      await session.delete({ type: 'CLAS', name }, {}).catch(() => {});
    }
    await session.close();
  }, 120_000);

  it('creates classes, activates them together and runs their tests', async () => {
    const report = await run(plan([base, user]));
    expect(report.problems).toEqual([]);
    expect(report.outcome).toBe('deployed');
    expect(results(report)).toEqual({ [BASE]: 'created', [USER]: 'created' });
    expect(report.checks.map((check) => `${check.check} ${check.name} ${check.status}`)).toEqual([
      `syntax ${BASE} passed`,
      `syntax ${USER} passed`,
      `unit-tests ${BASE} passed`,
      `unit-tests ${USER} no-tests`,
    ]);
  }, 180_000);

  it('finds nothing to do the second time', async () => {
    const report = await run(plan([base, user]));
    expect(report.outcome).toBe('unchanged');
    expect(results(report)).toEqual({ [BASE]: 'unchanged', [USER]: 'unchanged' });
  }, 120_000);

  it('reports a failing test with what the system said', async () => {
    const report = await run(plan([clas(BASE, 'result = 7.', tests(8))]));
    expect(report.outcome).toBe('deployed');
    expect(results(report)).toEqual({ [BASE]: 'changed' });
    const unit = report.checks.find((check) => check.check === 'unit-tests');
    expect(unit?.status).toBe('failed');
    expect(unit?.findings).toHaveLength(1);
    expect(unit?.findings[0]?.message).toContain('LTC_RUN=>RUNS');
    await run(plan([base]));
  }, 180_000);

  it('activates nothing when one object has an error, names it, and removes what it created', async () => {
    const report = await run(
      plan([clas(NEW, 'result = 1.'), clas(USER, 'result = no_such_variable.')]),
    );
    expect(report.outcome).toBe('failed');
    expect(report.problems).toEqual([
      `The activation failed on CLAS ${USER}. No object of the revision was activated.`,
    ]);
    expect(results(report)).toEqual({ [NEW]: 'withdrawn', [USER]: 'failed' });
    const failed = report.objects.find((object) => object.name === USER);
    expect(failed?.findings[0]).toMatchObject({ severity: 'error', part: 'main', line: 8 });

    // The class that was created is gone again, and the other one is active as it was.
    const session = await system().open();
    expect((await session.state({ type: 'CLAS', name: NEW })).exists).toBe(false);
    const [syntax] = await session.syntax([{ type: 'CLAS', name: USER }], 'active');
    expect(syntax?.status).toBe('passed');
    await session.close();
  }, 180_000);

  it('removes a class again whose source the system refused, although the system kept it', async () => {
    const report = await run(plan([clas(NEW, 'result = 1')]));
    expect(report.outcome).toBe('failed');
    expect(results(report)).toEqual({ [NEW]: 'failed' });
    const session = await system().open();
    expect((await session.state({ type: 'CLAS', name: NEW })).exists).toBe(false);
    await session.close();
  }, 180_000);

  it('does not delete a class that another one outside the revision uses', async () => {
    const report = await run(plan([], [BASE]));
    expect(report.outcome).toBe('refused');
    expect(report.problems).toEqual([
      `CLAS ${BASE} cannot be deleted: CLAS ${USER} in the package ${devclass} uses it, and the revision does not change that object.`,
    ]);
  }, 120_000);

  it('deletes in the order given, and then has nothing left', async () => {
    const report = await run(plan([], [USER, BASE]));
    expect(report.problems).toEqual([]);
    expect(results(report)).toEqual({ [USER]: 'deleted', [BASE]: 'deleted' });
    const again = await run(plan([], [USER, BASE]));
    expect(again.outcome).toBe('unchanged');
    expect(results(again)).toEqual({ [USER]: 'absent', [BASE]: 'absent' });
  }, 180_000);
});

describe.skipIf(!withTransport)('a deployment to a package that records changes', () => {
  const FIRST = 'ZCL_ECF_C_TBASE';
  const SECOND = 'ZCL_ECF_C_TUSER';
  const first = clas(FIRST, 'result = 7.', undefined, recordingPackage);
  const second = clas(
    SECOND,
    'result = NEW zcl_ecf_c_tbase( )->run( ).',
    undefined,
    recordingPackage,
  );
  const planned = (writes: DeployObject[], deletions: string[] = []): Plan => ({
    writes,
    deletions: deletions.map((name) => ({ type: 'CLAS', name, package: recordingPackage })),
    notes: [],
  });
  const system = () =>
    new Arc1Deployment({ url: url as string, apiKey: apiKey as string, label: systemName });
  let transport = process.env.ECF_CONTRACT_ARC1_TRANSPORT ?? '';
  const run = async (plan: Plan, request?: string) => {
    const session = await system().open();
    try {
      return await deploy(plan, session, request ? { transport: request } : {});
    } finally {
      await session.close();
    }
  };
  const results = (report: Awaited<ReturnType<typeof run>>) =>
    Object.fromEntries(report.objects.map((object) => [object.name, object.result]));

  afterAll(async () => {
    if (!withTransport || transport === '') return;
    const session = await system().open();
    for (const name of [SECOND, FIRST]) {
      await session.delete({ type: 'CLAS', name }, { transport }).catch(() => {});
    }
    await session.close();
  }, 120_000);

  it('knows that the package records changes, and has or creates a request with a target', async () => {
    const session = await system().open();
    expect(await session.records(recordingPackage)).toBe(true);
    if (transport === '') {
      const made = await session.createRequest({
        description: 'ECF contract test, safe to delete',
        package: recordingPackage,
      });
      expect(made).toMatchObject({ ok: true });
      if (made.ok) transport = made.request.id;
      console.warn(
        `Created the transport request ${transport}. Give it to later runs as ECF_CONTRACT_ARC1_TRANSPORT.`,
      );
    }
    const request = await session.request(transport);
    expect(request).toMatchObject({ id: transport, modifiable: true });
    // A request without target is refused for a package of a layer that has one.
    expect(request?.target).not.toBeNull();
    expect(await session.request(`${transport.slice(0, 4)}999999`)).toBeNull();
    await session.close();
  }, 120_000);

  it('is refused before anything is written without a request, and with one that does not exist', async () => {
    const without = await run(planned([first, second]));
    expect(without.outcome).toBe('refused');
    expect(without.problems).toEqual([
      `The package ${recordingPackage} records changes in transport requests, and the deployment was given no transport request.`,
    ]);
    const missing = `${transport.slice(0, 4)}999999`;
    const wrong = await run(planned([first, second]), missing);
    expect(wrong.problems).toEqual([
      `The transport request ${missing} does not exist in the system.`,
    ]);
    const session = await system().open();
    expect((await session.state({ type: 'CLAS', name: FIRST })).exists).toBe(false);
    await session.close();
  }, 120_000);

  it('records what it creates in the request, which then holds the objects', async () => {
    const report = await run(planned([first, second]), transport);
    expect(report.problems).toEqual([]);
    expect(results(report)).toEqual({ [FIRST]: 'created', [SECOND]: 'created' });
    expect(report.transport).toBe(transport);
    const session = await system().open();
    const request = await session.request(transport);
    for (const name of [FIRST, SECOND]) {
      expect(request?.objects).toContainEqual({ type: 'CLAS', name, whole: true });
      expect(await session.heldBy({ type: 'CLAS', name })).toMatchObject({ request: transport });
    }
    await session.close();
  }, 180_000);

  it('deletes with the request, which goes on holding what is gone, and creates it again', async () => {
    const gone = await run(planned([], [SECOND, FIRST]), transport);
    expect(gone.problems).toEqual([]);
    expect(results(gone)).toEqual({ [SECOND]: 'deleted', [FIRST]: 'deleted' });
    const session = await system().open();
    expect((await session.state({ type: 'CLAS', name: FIRST })).exists).toBe(false);
    expect(await session.heldBy({ type: 'CLAS', name: FIRST })).toMatchObject({
      request: transport,
    });
    await session.close();

    const again = await run(planned([first]), transport);
    expect(results(again)).toEqual({ [FIRST]: 'created' });
    const removed = await run(planned([], [FIRST]), transport);
    expect(results(removed)).toEqual({ [FIRST]: 'deleted' });
  }, 240_000);
});
