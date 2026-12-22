import { describe, expect, it } from 'vitest';
import { checkObjects, type DeploymentReport, deploy, objectsOfRequest } from '../src/index.ts';
import { FakeSystem } from './fake-system.ts';
import { classFiles, domainFiles, type Files, packageFiles, planOf, tableFiles } from './files.ts';

const PACKAGE = packageFiles('src/', 'Promotions');

/** A system that holds the files as active objects. */
function systemWith(files: Files): FakeSystem {
  const system = new FakeSystem();
  for (const object of planOf([], files).writes) system.seed(object);
  return system;
}

const results = (report: DeploymentReport) =>
  Object.fromEntries(
    report.objects.map((object) => [`${object.type} ${object.name}`, object.result]),
  );

const checks = (report: DeploymentReport) =>
  report.checks.map((check) => `${check.check} ${check.name}: ${check.status}`);

describe('a deployment', () => {
  it('creates what is new in the order of writing, activates it together, and checks it', async () => {
    const system = new FakeSystem();
    const head = [
      ...PACKAGE,
      ...domainFiles('ZPROMO_STATE', 'State', ['A']),
      ...tableFiles('ZPROMO_A'),
      ...classFiles('ZCL_PROMO', 'result = 1.', {
        testclasses: 'CLASS ltc DEFINITION FOR TESTING. ENDCLASS.',
      }),
    ];
    const report = await deploy(planOf([], head), system);

    expect(report.outcome).toBe('deployed');
    expect(report.problems).toEqual([]);
    expect(results(report)).toEqual({
      'DEVC ZPROMO': 'created',
      'DOMA ZPROMO_STATE': 'created',
      'TABL ZPROMO_A': 'created',
      'CLAS ZCL_PROMO': 'created',
    });
    expect(system.changes).toEqual([
      'create DEVC ZPROMO',
      'create DOMA ZPROMO_STATE',
      'create TABL ZPROMO_A',
      'create CLAS ZCL_PROMO',
      'write CLAS ZCL_PROMO testclasses',
      'activate DOMA ZPROMO_STATE, TABL ZPROMO_A, CLAS ZCL_PROMO',
    ]);
    // A domain has no source to check: its activation was its check.
    expect(checks(report)).toEqual([
      'syntax ZPROMO_A: passed',
      'syntax ZCL_PROMO: passed',
      'unit-tests ZCL_PROMO: passed',
    ]);
  });

  it('finds nothing to do the second time, and still checks', async () => {
    const system = new FakeSystem();
    const plan = planOf(
      [],
      [...PACKAGE, ...tableFiles('ZPROMO_A'), ...classFiles('ZCL_PROMO', 'result = 1.')],
    );
    await deploy(plan, system);
    system.changes.length = 0;

    const report = await deploy(plan, system);
    expect(report.outcome).toBe('unchanged');
    expect(system.changes).toEqual([]);
    expect(new Set(Object.values(results(report)))).toEqual(new Set(['unchanged']));
    // A class without tests has not passed its tests.
    expect(checks(report)).toEqual([
      'syntax ZPROMO_A: passed',
      'syntax ZCL_PROMO: passed',
      'unit-tests ZCL_PROMO: no-tests',
    ]);
  });

  it('writes only the part of a class that differs, and only if nobody changed it since', async () => {
    const base = [
      ...PACKAGE,
      ...classFiles('ZCL_PROMO', 'result = 1.', { testclasses: '" tests' }),
    ];
    const head = [
      ...PACKAGE,
      ...classFiles('ZCL_PROMO', 'result = 1.', { testclasses: '" more tests' }),
    ];
    const system = systemWith(base);

    const report = await deploy(planOf(base, head), system);
    expect(report.outcome).toBe('deployed');
    expect(results(report)).toEqual({ 'CLAS ZCL_PROMO': 'changed' });
    expect(system.changes).toEqual([
      'write CLAS ZCL_PROMO testclasses checked',
      'activate CLAS ZCL_PROMO',
    ]);
  });

  it('passes the transport request with every change', async () => {
    const system = new FakeSystem();
    const report = await deploy(
      planOf([], [...PACKAGE, ...classFiles('ZCL_A', 'result = 1.')]),
      system,
      {
        transport: 'A4HK900123',
      },
    );
    expect(report.transport).toBe('A4HK900123');
    // The activation takes none.
    expect(system.transports).toEqual(['A4HK900123', 'A4HK900123', undefined]);
  });

  it('activates what an earlier deployment wrote and did not activate', async () => {
    const files = [...PACKAGE, ...classFiles('ZCL_PROMO', 'result = 1.')];
    const system = new FakeSystem();
    const plan = planOf([], files);
    const clas = plan.writes[1];
    system.seed(plan.writes[0] as never);
    // As an interrupted deployment leaves it: created and written, never activated.
    await system.create(clas as never, {});
    system.changes.length = 0;

    const report = await deploy(plan, system);
    expect(report.outcome).toBe('deployed');
    expect(results(report)).toEqual({ 'DEVC ZPROMO': 'unchanged', 'CLAS ZCL_PROMO': 'activated' });
    expect(system.changes).toEqual(['activate CLAS ZCL_PROMO']);
  });

  it('activates a table that was written and never activated, although the system shows it as active', async () => {
    const files = [...PACKAGE, ...tableFiles('ZPROMO_A')];
    const system = systemWith(PACKAGE);
    const plan = planOf(PACKAGE, files);
    await system.create(plan.writes[0] as never, {});
    const state = await system.state({ type: 'TABL', name: 'ZPROMO_A' });
    expect(state.parts.main?.active).toBe(state.parts.main?.inactive);
    system.changes.length = 0;

    const report = await deploy(plan, system);
    expect(results(report)).toEqual({ 'TABL ZPROMO_A': 'activated' });
    expect(system.changes).toEqual(['activate TABL ZPROMO_A']);
  });

  it('compares the definition of a table without the layout the system gives it', async () => {
    const files = [...PACKAGE, ...tableFiles('ZPROMO_A')];
    const system = systemWith(files);
    const report = await deploy(planOf([], files), system);
    expect(report.outcome).toBe('unchanged');
    expect(system.changes).toEqual([]);
  });

  it('creates, changes and leaves alone objects that are written as values', async () => {
    const base = [...PACKAGE, ...domainFiles('ZPROMO_STATE', 'State', ['A'])];
    const head = [
      ...PACKAGE,
      ...domainFiles('ZPROMO_STATE', 'State', ['A', 'B']),
      ...domainFiles('ZPROMO_KIND', 'Kind'),
    ];
    const system = systemWith(base);

    const report = await deploy(planOf(base, head), system);
    expect(results(report)).toEqual({
      'DOMA ZPROMO_KIND': 'created',
      'DOMA ZPROMO_STATE': 'changed',
    });
    expect(system.changes).toEqual([
      'create DOMA ZPROMO_KIND',
      'values DOMA ZPROMO_STATE',
      'activate DOMA ZPROMO_KIND, DOMA ZPROMO_STATE',
    ]);
    system.changes.length = 0;
    expect((await deploy(planOf(base, head), system)).outcome).toBe('unchanged');
    expect(system.changes).toEqual([]);
  });

  it('writes the technical settings of a table after the table is active', async () => {
    const system = systemWith(PACKAGE);
    const head = [
      ...PACKAGE,
      ...tableFiles('ZPROMO_A', { settings: { TABKAT: '1', TABART: 'APPL1', BUFALLOW: 'N' } }),
    ];
    const report = await deploy(planOf(PACKAGE, head), system);
    expect(report.outcome).toBe('deployed');
    expect(system.changes).toEqual([
      'create TABL ZPROMO_A',
      'activate TABL ZPROMO_A',
      'settings TABL ZPROMO_A written',
    ]);
    expect(system.objects.get('TABL ZPROMO_A')?.settings).toMatchObject({
      dataClass: 'APPL1',
      sizeCategory: 1,
    });

    // Settings alone are a change, too.
    system.changes.length = 0;
    const again = [
      ...PACKAGE,
      ...tableFiles('ZPROMO_A', { settings: { TABKAT: '3', TABART: 'APPL1', BUFALLOW: 'N' } }),
    ];
    const second = await deploy(planOf(head, again), system);
    expect(results(second)).toEqual({ 'TABL ZPROMO_A': 'changed' });
    expect(system.changes).toEqual(['settings TABL ZPROMO_A written']);
  });
});

describe('a deployment that is refused', () => {
  it('writes nothing when the package of a new object does not exist', async () => {
    const system = new FakeSystem();
    const report = await deploy(
      planOf(PACKAGE, [...PACKAGE, ...classFiles('ZCL_A', 'result = 1.')]),
      system,
    );
    expect(report.outcome).toBe('refused');
    expect(report.problems).toEqual([
      'The package ZPROMO does not exist in the system, and the revision does not create it.',
    ]);
    expect(results(report)).toEqual({ 'CLAS ZCL_A': 'not-written' });
    expect(system.changes).toEqual([]);
    expect(report.checks).toEqual([]);
  });

  it('writes nothing when an object is in another package in the system', async () => {
    const files = [...PACKAGE, ...classFiles('ZCL_A', 'result = 1.')];
    const system = systemWith(files);
    (system.objects.get('CLAS ZCL_A') as { package: string }).package = '$TMP';
    const report = await deploy(
      planOf(files, [...PACKAGE, ...classFiles('ZCL_A', 'result = 2.')]),
      system,
    );
    expect(report.outcome).toBe('refused');
    expect(report.problems).toEqual([
      'CLAS ZCL_A is in the package $TMP in the system, and in ZPROMO in the files.',
    ]);
    expect(system.changes).toEqual([]);
  });

  it('writes nothing when the system cannot be read', async () => {
    const system = new FakeSystem();
    system.broken.add('state');
    const report = await deploy(planOf([], PACKAGE), system);
    expect(report.outcome).toBe('refused');
    expect(report.problems).toEqual(['The system could not be read: The system does not answer.']);
    expect(system.changes).toEqual([]);
  });

  it('does not delete what an object outside the revision uses', async () => {
    const base = [
      ...PACKAGE,
      ...classFiles('ZCL_USED', 'result = 1.'),
      ...classFiles('ZCL_USER', 'result = NEW zcl_used( )->run( ).'),
    ];
    const head = [...PACKAGE, ...classFiles('ZCL_USER', 'result = NEW zcl_used( )->run( ).')];
    const system = systemWith(base);
    const report = await deploy(planOf(base, head), system);
    expect(report.outcome).toBe('refused');
    expect(report.problems).toEqual([
      'CLAS ZCL_USED cannot be deleted: CLAS ZCL_USER in the package ZPROMO uses it, and the revision does not change that object.',
    ]);
    expect(results(report)).toEqual({ 'CLAS ZCL_USED': 'not-deleted' });
    expect(system.changes).toEqual([]);
  });

  it('does not delete when the system returns only a part of the users', async () => {
    const base = [...PACKAGE, ...classFiles('ZCL_USED', 'result = 1.')];
    const system = systemWith(base);
    system.cutUsers = true;
    const report = await deploy(planOf(base, PACKAGE), system);
    expect(report.outcome).toBe('refused');
    expect(report.problems[0]).toMatch(/returned only a part of the list/);
    expect(system.changes).toEqual([]);
  });
});

describe('a deployment that fails', () => {
  it('activates nothing after a write the system refused, and removes what it created', async () => {
    const base = [...PACKAGE, ...classFiles('ZCL_OLD', 'result = 1.')];
    const head = [
      ...PACKAGE,
      ...classFiles('ZCL_A', 'result = 1.'),
      ...classFiles('ZCL_B', 'REFUSED'),
      ...classFiles('ZCL_C', 'result = 3.'),
      ...classFiles('ZCL_OLD', 'result = 11.'),
    ];
    const system = systemWith(base);
    const report = await deploy(planOf(base, head), system);

    expect(report.outcome).toBe('failed');
    expect(report.problems).toEqual([
      'CLAS ZCL_B: The system refused to create it: The source could not be saved.',
    ]);
    expect(results(report)).toEqual({
      'CLAS ZCL_A': 'withdrawn',
      'CLAS ZCL_B': 'failed',
      'CLAS ZCL_C': 'not-written',
      'CLAS ZCL_OLD': 'not-written',
    });
    expect(system.changes).toEqual([
      'create CLAS ZCL_A',
      'create CLAS ZCL_B',
      // The system kept ZCL_B as an empty template; that is removed as well.
      'delete CLAS ZCL_B',
      'delete CLAS ZCL_A',
    ]);
    expect([...system.objects.keys()].sort()).toEqual(['CLAS ZCL_OLD', 'DEVC ZPROMO']);
    expect(report.checks).toEqual([]);
  });

  it('names the object the activation failed on, and where in its source', async () => {
    const base = [...PACKAGE, ...classFiles('ZCL_OLD', 'result = 1.')];
    const head = [
      ...PACKAGE,
      ...classFiles('ZCL_NEW', 'SYNTAX ERROR'),
      ...classFiles('ZCL_OLD', 'result = NEW zcl_new( )->run( ).'),
    ];
    const system = systemWith(base);
    const report = await deploy(planOf(base, head), system);

    expect(report.outcome).toBe('failed');
    expect(report.problems).toEqual([
      'The activation failed on CLAS ZCL_NEW. No object of the revision was activated.',
    ]);
    expect(results(report)).toEqual({ 'CLAS ZCL_NEW': 'failed', 'CLAS ZCL_OLD': 'restored' });
    const failed = report.objects.find((object) => object.name === 'ZCL_NEW');
    expect(failed?.messages).toEqual([
      'The source has an error.',
      'It was created by this deployment and removed again.',
    ]);
    expect(failed?.findings).toEqual([
      { severity: 'error', message: 'The statement is not known.', part: 'main', line: 8 },
    ]);
    expect(report.objects.find((object) => object.name === 'ZCL_OLD')?.messages).toEqual([
      'It was put back as it was.',
    ]);
    // The new class is gone again; the old one is as it was, with no other version left behind.
    expect(system.objects.has('CLAS ZCL_NEW')).toBe(false);
    expect(system.objects.get('CLAS ZCL_OLD')?.active?.get('main')).toContain('result = 1.');
    expect(await system.inactive()).toEqual([]);

    // With the error corrected, the same deployment goes through.
    const corrected = [
      ...PACKAGE,
      ...classFiles('ZCL_NEW', 'result = 2.'),
      ...classFiles('ZCL_OLD', 'result = NEW zcl_new( )->run( ).'),
    ];
    const second = await deploy(planOf(base, corrected), system);
    expect(second.outcome).toBe('deployed');
    expect(results(second)).toEqual({ 'CLAS ZCL_NEW': 'created', 'CLAS ZCL_OLD': 'changed' });
  });

  it('puts values back as they were', async () => {
    const base = [...PACKAGE, ...domainFiles('ZPROMO_STATE', 'State', ['A'])];
    const head = [
      ...PACKAGE,
      ...domainFiles('ZPROMO_STATE', 'State', ['A', 'B']),
      ...classFiles('ZCL_NEW', 'SYNTAX ERROR'),
    ];
    const system = systemWith(base);
    const report = await deploy(planOf(base, head), system);
    expect(results(report)).toEqual({ 'DOMA ZPROMO_STATE': 'restored', 'CLAS ZCL_NEW': 'failed' });
    const stored = system.objects.get('DOMA ZPROMO_STATE');
    expect(stored?.activeValues).toMatchObject({ value: { fixedValues: [{ low: 'A' }] } });
    expect(await system.inactive()).toEqual([]);
  });

  it('leaves an object with the version that was not active before, when it had one', async () => {
    const base = [...PACKAGE, ...classFiles('ZCL_OLD', 'result = 1.')];
    const system = systemWith(base);
    // Someone is working on the class: a version that is not active.
    const [working] = planOf(base, [...PACKAGE, ...classFiles('ZCL_OLD', 'result = 5.')]).writes;
    if (working?.definition.kind !== 'source') throw new Error('A class is written as source.');
    const [main] = working.definition.parts;
    if (!main) throw new Error('A class has a main source.');
    await system.writePart(working, main, {});
    system.changes.length = 0;

    const head = [
      ...PACKAGE,
      ...classFiles('ZCL_OLD', 'result = 2.'),
      ...classFiles('ZCL_NEW', 'SYNTAX ERROR'),
    ];
    const report = await deploy(planOf(base, head), system);
    expect(results(report)).toEqual({ 'CLAS ZCL_NEW': 'failed', 'CLAS ZCL_OLD': 'restored' });
    expect(report.objects.find((object) => object.name === 'ZCL_OLD')?.messages).toEqual([
      'It was put back as it was: with a version that is not active, which it had before.',
    ]);
    const stored = system.objects.get('CLAS ZCL_OLD');
    expect(stored?.active?.get('main')).toContain('result = 1.');
    expect(stored?.draft?.get('main')).toContain('result = 5.');
    // The version in progress is not activated by taking the deployment back.
    expect(system.changes.filter((change) => change.startsWith('activate'))).toEqual([
      'activate CLAS ZCL_NEW, CLAS ZCL_OLD',
    ]);
  });

  it('does not activate a part it added to an object, when it takes the deployment back', async () => {
    const base = [
      ...PACKAGE,
      ...classFiles('ZCL_PROMO', 'result = 1.'),
      ...classFiles('ZCL_OLD', 'result = 1.'),
    ];
    const head = [
      ...PACKAGE,
      // The class gets tests: a part the system does not have yet.
      ...classFiles('ZCL_PROMO', 'result = 2.', { testclasses: '" new tests' }),
      ...classFiles('ZCL_ZZZ', 'REFUSED'),
      ...classFiles('ZCL_OLD', 'result = 1.'),
    ];
    const system = systemWith(base);
    // A system that has no such part until it is written. (An ABAP system keeps an empty
    // template of every part of a class; other systems and other parts need not.)
    system.objects.get('CLAS ZCL_PROMO')?.active?.delete('testclasses');
    const report = await deploy(planOf(base, head), system);

    expect(report.outcome).toBe('failed');
    expect(results(report)).toMatchObject({ 'CLAS ZCL_PROMO': 'draft', 'CLAS ZCL_ZZZ': 'failed' });
    expect(report.objects.find((object) => object.name === 'ZCL_PROMO')?.messages).toEqual([
      'The active version is as it was. The system also holds a version that is not active, with what this deployment added and could not take away again: testclasses.',
    ]);
    const stored = system.objects.get('CLAS ZCL_PROMO');
    // What runs is what ran before: no new tests, and the old source.
    expect(stored?.active?.get('main')).toContain('result = 1.');
    expect(stored?.active?.has('testclasses')).toBe(false);
    expect(stored?.draft?.get('main')).toContain('result = 1.');
    expect(system.changes.filter((change) => change.startsWith('activate'))).toEqual([]);
  });

  it('writes nothing to a part it could not read before', async () => {
    const base = [...PACKAGE, ...classFiles('ZCL_OLD', 'result = 1.')];
    const head = [...PACKAGE, ...classFiles('ZCL_OLD', 'result = 2.')];
    const system = systemWith(base);
    const source = system.source.bind(system);
    let asked = 0;
    system.source = async (ref, part) => {
      asked += 1;
      // The plan read it; the read before the write is refused.
      if (asked > 1) throw new Error('No authorization to read ZCL_OLD.');
      return source(ref, part);
    };
    const report = await deploy(planOf(base, head), system);
    expect(report.outcome).toBe('failed');
    expect(report.problems.join(' ')).toContain('No authorization to read ZCL_OLD.');
    expect(system.changes).toEqual([]);
    expect(system.objects.get('CLAS ZCL_OLD')?.active?.get('main')).toContain('result = 1.');
  });

  it('says so when what it wrote cannot be put back', async () => {
    const base = [...PACKAGE, ...classFiles('ZCL_OLD', 'result = 1.')];
    const head = [
      ...PACKAGE,
      ...classFiles('ZCL_OLD', 'result = 2.'),
      ...classFiles('ZCL_NEW', 'SYNTAX ERROR'),
    ];
    const system = systemWith(base);
    const write = system.writePart.bind(system);
    let writes = 0;
    system.writePart = async (object, part, options) => {
      writes += 1;
      return writes > 1
        ? { ok: false, message: 'The object is locked.' }
        : write(object, part, options);
    };
    const report = await deploy(planOf(base, head), system);
    expect(results(report)).toEqual({ 'CLAS ZCL_NEW': 'failed', 'CLAS ZCL_OLD': 'draft' });
    expect(report.objects.find((object) => object.name === 'ZCL_OLD')?.messages).toEqual([
      'The system holds the version that was written. It is not active, and could not be put back: The object is locked.',
    ]);
  });

  it('does not believe an activation until the active version was read', async () => {
    const system = systemWith(PACKAGE);
    system.keptInactive.add('CLAS ZCL_A');
    const report = await deploy(
      planOf(PACKAGE, [...PACKAGE, ...classFiles('ZCL_A', 'result = 1.')]),
      system,
    );
    expect(report.outcome).toBe('failed');
    expect(report.problems).toEqual([
      'CLAS ZCL_A: the active version is not the one that was written.',
    ]);
    expect(results(report)).toEqual({ 'CLAS ZCL_A': 'failed' });
    expect(report.checks).toEqual([]);
  });

  it('refuses to overwrite a part that was changed since it was read', async () => {
    const base = [...PACKAGE, ...classFiles('ZCL_A', 'result = 1.')];
    const system = systemWith(base);
    const plan = planOf(base, [...PACKAGE, ...classFiles('ZCL_A', 'result = 2.')]);
    // Someone writes between the reading and the writing of the deployment.
    const state = system.state.bind(system);
    let first = true;
    system.state = async (ref) => {
      const result = await state(ref);
      if (first && ref.type === 'CLAS') {
        first = false;
        system.objects.get('CLAS ZCL_A')?.active?.set('main', 'changed by someone else');
      }
      return result;
    };
    const report = await deploy(plan, system);
    expect(report.outcome).toBe('failed');
    expect(report.problems).toEqual([
      'CLAS ZCL_A: The system refused the part main: The source was changed since it was read.',
    ]);
    // Nothing of this deployment was written, so nothing is put back over the other change,
    // and nothing is activated.
    expect(system.changes).toEqual(['write CLAS ZCL_A main checked']);
    expect(system.objects.get('CLAS ZCL_A')?.active?.get('main')).toBe('changed by someone else');
  });

  it('reports a deletion the system refused, after the rest was done', async () => {
    const base = [
      ...PACKAGE,
      ...classFiles('ZCL_A', 'result = 1.'),
      ...classFiles('ZCL_GONE', 'result = 0.'),
    ];
    const head = [...PACKAGE, ...classFiles('ZCL_A', 'result = 2.')];
    const system = systemWith(base);
    system.undeletable.add('CLAS ZCL_GONE');
    const report = await deploy(planOf(base, head), system);
    expect(report.outcome).toBe('failed');
    expect(results(report)).toEqual({ 'CLAS ZCL_A': 'changed', 'CLAS ZCL_GONE': 'failed' });
    expect(report.problems).toEqual(['CLAS ZCL_GONE could not be deleted.']);
  });
});

describe('deletions', () => {
  it('are carried out after the objects of the revision that used them are active', async () => {
    const base = [
      ...PACKAGE,
      ...classFiles('ZCL_USED', 'result = 1.'),
      ...classFiles('ZCL_USER', 'result = NEW zcl_used( )->run( ).'),
    ];
    const head = [...PACKAGE, ...classFiles('ZCL_USER', 'result = 1.')];
    const system = systemWith(base);
    const report = await deploy(planOf(base, head), system);
    expect(report.outcome).toBe('deployed');
    expect(results(report)).toEqual({ 'CLAS ZCL_USER': 'changed', 'CLAS ZCL_USED': 'deleted' });
    expect(system.changes).toEqual([
      'write CLAS ZCL_USER main checked',
      'activate CLAS ZCL_USER',
      'delete CLAS ZCL_USED',
    ]);
  });

  it('of what is gone already are no error', async () => {
    const base = [...PACKAGE, ...classFiles('ZCL_GONE', 'result = 1.')];
    const system = systemWith(PACKAGE);
    const report = await deploy(planOf(base, PACKAGE), system);
    expect(report.outcome).toBe('unchanged');
    expect(results(report)).toEqual({ 'CLAS ZCL_GONE': 'absent' });
    expect(system.changes).toEqual([]);
  });
});

describe('a deployment to packages that record changes', () => {
  const NEW = { softwareComponent: 'HOME', transportLayer: 'ZDEV' };

  /** A system that holds the files as active objects, in a package that records. */
  const recordingWith = (files: Files): FakeSystem => {
    const system = systemWith(files);
    system.recording.add('ZPROMO');
    system.open('REQ-A');
    return system;
  };

  it('creates the package as the system wants it, and records everything in the request', async () => {
    const system = new FakeSystem();
    system.open('REQ-A');
    const head = [...PACKAGE, ...classFiles('ZCL_A', 'result = 1.')];
    const report = await deploy(planOf([], head), system, { transport: 'REQ-A', newPackages: NEW });
    expect(report.outcome).toBe('deployed');
    expect(system.packageSettings.get('ZPROMO')).toEqual(NEW);
    expect((await system.request('REQ-A'))?.objects.map((object) => object.name)).toEqual([
      'ZPROMO',
      'ZCL_A',
    ]);
  });

  it('is refused before anything is written when it was given no request', async () => {
    // A package that exists and records.
    const system = recordingWith(PACKAGE);
    const head = [...PACKAGE, ...classFiles('ZCL_A', 'result = 1.')];
    const report = await deploy(planOf(PACKAGE, head), system);
    expect(report.outcome).toBe('refused');
    expect(report.problems).toEqual([
      'The package ZPROMO records changes in transport requests, and the deployment was given no transport request.',
    ]);
    expect(system.changes).toEqual([]);

    // A package the deployment would create as one that records. Without this check the system
    // was seen to create the package, with a request of its own making, and to refuse the rest.
    const empty = new FakeSystem();
    const second = await deploy(planOf([], head), empty, { newPackages: NEW });
    expect(second.outcome).toBe('refused');
    expect(empty.changes).toEqual([]);
  });

  it('is refused when the request does not exist or is released', async () => {
    const system = recordingWith(PACKAGE);
    const plan = planOf(PACKAGE, [...PACKAGE, ...classFiles('ZCL_A', 'result = 1.')]);
    expect((await deploy(plan, system, { transport: 'REQ-X' })).problems).toEqual([
      'The transport request REQ-X does not exist in the system.',
    ]);
    (system.requests.get('REQ-A') as { released: boolean }).released = true;
    expect((await deploy(plan, system, { transport: 'REQ-A' })).problems).toEqual([
      'The transport request REQ-A is released and takes no more changes.',
    ]);
    expect(system.changes).toEqual([]);
  });

  it('is refused when another request holds an object it would change or delete', async () => {
    const base = [
      ...PACKAGE,
      ...classFiles('ZCL_A', 'result = 1.'),
      ...classFiles('ZCL_B', 'result = 2.'),
      ...classFiles('ZCL_C', 'result = 3.'),
    ];
    const system = recordingWith(base);
    system.open('REQ-B', 'OTHER');
    system.held.set('CLAS ZCL_A', 'REQ-B');
    system.held.set('CLAS ZCL_B', 'REQ-B');
    // Held by the request of the deployment itself, as after an earlier deployment.
    system.held.set('CLAS ZCL_C', 'REQ-A');
    const head = [
      ...PACKAGE,
      ...classFiles('ZCL_A', 'result = 11.'),
      ...classFiles('ZCL_C', 'result = 33.'),
    ];
    const report = await deploy(planOf(base, head), system, { transport: 'REQ-A' });
    expect(report.outcome).toBe('refused');
    expect(report.problems).toEqual([
      'CLAS ZCL_A is held by the transport request REQ-B of OTHER, and the system takes changes to it in that request only.',
      'CLAS ZCL_B is held by the transport request REQ-B of OTHER, and the system takes changes to it in that request only.',
    ]);
    expect(system.changes).toEqual([]);
  });

  it('needs no request when nothing in such a package is written', async () => {
    const files = [...PACKAGE, ...classFiles('ZCL_A', 'result = 1.')];
    const system = recordingWith(files);
    const report = await deploy(planOf([], files), system);
    expect(report.outcome).toBe('unchanged');

    // Settings of a table alone are a change that is recorded.
    const table = [...PACKAGE, ...tableFiles('ZPROMO_A', { settings: { TABKAT: '3' } })];
    const second = recordingWith([...PACKAGE, ...tableFiles('ZPROMO_A')]);
    expect((await deploy(planOf([], table), second)).outcome).toBe('refused');
    expect((await deploy(planOf([], table), second, { transport: 'REQ-A' })).outcome).toBe(
      'deployed',
    );
  });

  it('does not create a local package in a package that records', async () => {
    const system = recordingWith(PACKAGE);
    const head = [...PACKAGE, ...packageFiles('src/util/', 'Helpers')];
    const report = await deploy(planOf(PACKAGE, head), system, { transport: 'REQ-A' });
    expect(report.problems).toEqual([
      'The package ZPROMO_UTIL would be created as a local package in ZPROMO, which records changes in transport requests. The deployment has to be told the software component and the transport layer of new packages.',
    ]);
    expect(system.changes).toEqual([]);
    const told = await deploy(planOf(PACKAGE, head), system, {
      transport: 'REQ-A',
      newPackages: NEW,
    });
    expect(told.outcome).toBe('deployed');
    expect(system.recording.has('ZPROMO_UTIL')).toBe(true);
  });

  it('reads afterwards that the request holds what it wrote, as the object or as parts of it', async () => {
    const base = [
      ...PACKAGE,
      ...classFiles('ZCL_A', 'result = 1.'),
      ...classFiles('ZCL_AB', 'result = 2.'),
      ...classFiles('ZCL_GONE', 'result = 3.'),
      ...tableFiles('ZPROMO_A'),
    ];
    const head = [
      ...PACKAGE,
      ...classFiles('ZCL_A', 'result = 11.'),
      ...classFiles('ZCL_AB', 'result = 22.'),
      ...tableFiles('ZPROMO_A', { settings: { TABKAT: '3' } }),
      ...classFiles('ZCL_NEW', 'result = 4.'),
    ];
    const system = recordingWith(base);
    // Objects that came with an earlier request are recorded as parts.
    system.inParts.add('CLAS ZCL_A').add('TABL ZPROMO_A');
    const report = await deploy(planOf(base, head), system, { transport: 'REQ-A' });
    expect(report.outcome).toBe('deployed');
    expect(report.notRecorded).toEqual([]);
    expect(report.notes).toEqual([]);

    // A part of a class with a longer name does not stand for the class.
    const second = recordingWith(base);
    second.inParts.add('CLAS ZCL_AB');
    second.unlisted.add('CLAS ZCL_A').add('CLAS ZCL_GONE');
    const missing = await deploy(planOf(base, head), second, { transport: 'REQ-A' });
    expect(missing.outcome).toBe('deployed');
    expect(missing.notRecorded).toEqual([
      { type: 'CLAS', name: 'ZCL_A' },
      { type: 'CLAS', name: 'ZCL_GONE' },
    ]);
    expect(missing.notes).toEqual([
      'CLAS ZCL_A is not in the transport request REQ-A after the deployment.',
      'CLAS ZCL_GONE is not in the transport request REQ-A after the deployment.',
    ]);
  });

  it('takes back a failed deployment in the same request', async () => {
    const base = [...PACKAGE, ...classFiles('ZCL_A', 'result = 1.')];
    const system = recordingWith(base);
    const head = [
      ...PACKAGE,
      ...classFiles('ZCL_A', 'SYNTAX ERROR'),
      ...classFiles('ZCL_NEW', 'result = 2.'),
    ];
    const report = await deploy(planOf(base, head), system, { transport: 'REQ-A' });
    expect(report.outcome).toBe('failed');
    expect(results(report)).toEqual({ 'CLAS ZCL_A': 'failed', 'CLAS ZCL_NEW': 'withdrawn' });
    // The request goes on holding the class that was created and removed again.
    expect(system.held.get('CLAS ZCL_NEW')).toBe('REQ-A');
    expect(system.objects.has('CLAS ZCL_NEW')).toBe(false);
  });
});

describe('the checks after a deployment', () => {
  const files = [
    ...PACKAGE,
    ...classFiles('ZCL_A', 'result = 1. " ATC FINDING', {
      testclasses: 'CLASS ltc DEFINITION FOR TESTING. " FAILS\nENDCLASS.',
    }),
  ];

  it('report failed tests and findings with what the system said', async () => {
    const system = new FakeSystem();
    const report = await deploy(planOf([], files), system, {
      checks: { atc: { variant: 'ZECF' } },
    });
    expect(report.outcome).toBe('deployed');
    expect(checks(report)).toEqual([
      'syntax ZCL_A: passed',
      'unit-tests ZCL_A: failed',
      'atc ZCL_A: failed',
    ]);
    expect(report.checks[1]?.findings).toEqual([
      { severity: 'error', message: 'Expected 1, was 2.', part: 'testclasses' },
    ]);
    expect(system.calls).toContain('atc CLAS ZCL_A ZECF');
  });

  it('leave the ATC out for the object types named, and say so instead of passing', async () => {
    const system = new FakeSystem();
    const report = await deploy(planOf([], files), system, {
      checks: { unitTests: false, atc: { except: ['CLAS'] } },
    });
    expect(checks(report)).toEqual(['syntax ZCL_A: passed', 'atc ZCL_A: left-out']);
    expect(report.checks[1]?.reason).toBe('The ATC is left out for objects of type CLAS.');
    // The system was not asked.
    expect(system.calls.some((call) => call.startsWith('atc '))).toBe(false);
  });

  it('say which did not run, and never count those as passed', async () => {
    const system = new FakeSystem();
    system.broken.add('syntax').add('unit-tests').add('atc');
    const report = await deploy(planOf([], files), system, { checks: { atc: true } });
    expect(report.outcome).toBe('deployed');
    expect(report.checks.map((check) => [check.check, check.status, check.reason])).toEqual([
      ['syntax', 'not-run', 'The check is not available.'],
      ['unit-tests', 'not-run', 'The test run is not available.'],
      ['atc', 'not-run', 'The check is not available.'],
    ]);
  });

  it('run only those that are asked for', async () => {
    const system = new FakeSystem();
    const report = await deploy(planOf([], files), system, {
      checks: { syntax: false, unitTests: false },
    });
    expect(report.checks).toEqual([]);
  });
});

describe('what a transport request holds', () => {
  it('is each object once, whether the request records it whole or by its parts', () => {
    const { objects, other } = objectsOfRequest({
      objects: [
        { type: 'CLAS', name: 'ZCL_ORDER', whole: true },
        // A method and an include of the same class, as the system names them.
        { type: 'METH', name: `${'ZCL_ORDER'.padEnd(30)}TOTAL`, whole: false },
        { type: 'CPUB', name: 'ZCL_ORDER', whole: false },
        { type: 'METH', name: 'ZCL_TAX=======================CM001', whole: false },
        { type: 'MESS', name: 'ZORDERS001', whole: false },
        { type: 'MESS', name: 'ZORDERS002', whole: false },
        { type: 'TABT', name: 'ZORDER_ITEM', whole: false },
        { type: 'DEVC', name: 'zorders', whole: true },
      ],
    });
    expect(objects).toEqual([
      { type: 'CLAS', name: 'ZCL_ORDER' },
      { type: 'CLAS', name: 'ZCL_TAX' },
      { type: 'MSAG', name: 'ZORDERS' },
      { type: 'TABL', name: 'ZORDER_ITEM' },
      { type: 'DEVC', name: 'ZORDERS' },
    ]);
    expect(other).toEqual([]);
  });

  it('names an entry it cannot tell the object of, so that nobody takes it for checked', () => {
    const { objects, other } = objectsOfRequest({
      objects: [
        // A single function module: the request does not say which function group it is in.
        { type: 'FUNC', name: 'Z_ORDER_TOTAL', whole: false },
        { type: 'REPS', name: 'ZORDER_REPORT', whole: false },
        { type: 'TABU', name: 'ZORDER_CUST', whole: true },
      ],
    });
    // Table contents are an entry of their own kind: there is an object to name, and no check for it.
    expect(objects).toEqual([{ type: 'TABU', name: 'ZORDER_CUST' }]);
    expect(other).toEqual(['LIMU FUNC Z_ORDER_TOTAL', 'LIMU REPS ZORDER_REPORT']);
  });
});

describe('the checks of objects as the system holds them', () => {
  it('run on what is there, write nothing, and take the ATC for objects with source', async () => {
    const system = systemWith([
      ...PACKAGE,
      ...classFiles('ZCL_A', 'result = 1. " ATC FINDING', {
        testclasses: 'CLASS ltc DEFINITION FOR TESTING.\nENDCLASS.',
      }),
      ...domainFiles('ZD_KIND', 'Kind'),
    ]);
    system.changes.length = 0;
    const reports = await checkObjects(
      system,
      [
        { type: 'CLAS', name: 'ZCL_A' },
        { type: 'DOMA', name: 'ZD_KIND' },
      ],
      { syntax: true, unitTests: true, atc: { variant: 'STRICT' } },
      (ref) => ref.type === 'CLAS',
    );
    expect(
      reports.map((report) => `${report.check} ${report.type} ${report.name} ${report.status}`),
    ).toEqual([
      'syntax CLAS ZCL_A passed',
      'unit-tests CLAS ZCL_A passed',
      'atc CLAS ZCL_A failed',
    ]);
    expect(system.calls).toContain('atc CLAS ZCL_A STRICT');
    expect(system.changes).toEqual([]);
  });
});
