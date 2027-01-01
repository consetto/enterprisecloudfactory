import { describe, expect, it } from 'vitest';
import {
  bringsOnly,
  checkObjects,
  type DeploymentReport,
  deploy,
  objectsOfRequest,
} from '../src/index.ts';
import { FakeSystem } from './fake-system.ts';
import {
  classFiles,
  dataElementFiles,
  domainFiles,
  type Files,
  groupFiles,
  messageClassFiles,
  packageFiles,
  planFrom,
  planOf,
  planOnTop,
  programFiles,
  serviceBindingFiles,
  tableFiles,
} from './files.ts';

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

  it('creates, changes and leaves alone a data element, a message class and a service binding', async () => {
    const files = (state: string, messages: Record<string, string>, definition: string) => [
      ...PACKAGE,
      ...domainFiles('ZPROMO_STATE', 'State', ['A']),
      ...dataElementFiles('ZPROMO_STATE_E', state, 'ZPROMO_STATE'),
      ...messageClassFiles('ZPROMO', 'Promotion messages', messages),
      ...serviceBindingFiles('ZUI_PROMO_O4', 'Promotions, OData V4', definition),
    ];
    const base = files('State', { '001': 'Product &amp;1 is unknown.' }, 'ZUI_PROMO');
    const system = systemWith(PACKAGE);
    const first = await deploy(planOf(PACKAGE, base), system);
    expect(first.outcome).toBe('deployed');
    expect(results(first)).toEqual({
      'DOMA ZPROMO_STATE': 'created',
      'DTEL ZPROMO_STATE_E': 'created',
      'MSAG ZPROMO': 'created',
      'SRVB ZUI_PROMO_O4': 'created',
    });
    // The second time the system holds each as git has it: nothing is written.
    system.changes.length = 0;
    expect((await deploy(planOf(PACKAGE, base), system)).outcome).toBe('unchanged');
    expect(system.changes).toEqual([]);

    // A label, a message more and another service definition: each is seen as a change.
    const head = files(
      'State of a promotion',
      { '001': 'Product &amp;1 is unknown.', '002': 'Promotion &amp;1 overlaps &amp;2.' },
      'ZUI_PROMO_2',
    );
    const second = await deploy(planOf(base, head), system);
    expect(results(second)).toEqual({
      'DTEL ZPROMO_STATE_E': 'changed',
      'MSAG ZPROMO': 'changed',
      'SRVB ZUI_PROMO_O4': 'changed',
    });
    expect(system.changes.filter((change) => change.startsWith('values'))).toEqual([
      'values DTEL ZPROMO_STATE_E',
      'values MSAG ZPROMO',
      'values SRVB ZUI_PROMO_O4',
    ]);
  });

  it('does not take for a change what a deployment never writes: other languages, and publishing', async () => {
    const files = (german: Record<string, string>, published: boolean) => [
      ...PACKAGE,
      ...messageClassFiles(
        'ZPROMO',
        'Promotion messages',
        { '001': 'Product &amp;1 is unknown.' },
        german,
      ),
      ...serviceBindingFiles('ZUI_PROMO_O4', 'Promotions, OData V4', 'ZUI_PROMO', published),
    ];
    const base = files({}, false);
    const system = systemWith(base);
    // The files changed, so both objects are in the plan. The system holds all that is written.
    const report = await deploy(
      planOf(base, files({ '001': 'Produkt &amp;1 ist unbekannt.' }, true)),
      system,
    );
    expect(report.outcome).toBe('unchanged');
    expect(results(report)).toEqual({
      'MSAG ZPROMO': 'unchanged',
      'SRVB ZUI_PROMO_O4': 'unchanged',
    });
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

describe('a deployment of programs', () => {
  const forms = (line = 'WRITE 1.') =>
    programFiles('ZPROMO_FORMS', { kind: 'I', source: `FORM run.\n  ${line}\nENDFORM.\n` });
  const report = (symbols: Record<string, string>, source = 'INCLUDE zpromo_forms.') =>
    programFiles('ZPROMO_REPORT', {
      title: 'List promotions',
      source: `REPORT zpromo_report.\n${source}\n`,
      symbols,
    });

  it('writes the text elements after the program is active, and only when they differ', async () => {
    const system = systemWith(PACKAGE);
    const head = [...PACKAGE, ...forms(), ...report({ '001': 'Campaign' })];
    const first = await deploy(planOf(PACKAGE, head), system);
    expect(first.outcome).toBe('deployed');
    expect(system.changes).toEqual([
      'create PROG ZPROMO_FORMS',
      'create PROG ZPROMO_REPORT',
      'activate PROG ZPROMO_FORMS, PROG ZPROMO_REPORT',
      'texts PROG ZPROMO_REPORT written',
    ]);
    system.changes.length = 0;
    const again = await deploy(planOf(PACKAGE, head), system);
    expect(results(again)).toEqual({
      'PROG ZPROMO_FORMS': 'unchanged',
      'PROG ZPROMO_REPORT': 'unchanged',
    });
    expect(system.changes).toEqual([]);

    const changed = [...PACKAGE, ...forms(), ...report({ '001': 'Promotion' })];
    const texts = await deploy(planFrom(head, changed), system);
    expect(results(texts)).toEqual({ 'PROG ZPROMO_REPORT': 'changed' });
    expect(system.changes).toEqual(['texts PROG ZPROMO_REPORT written']);
  });

  it('fails when the system refuses the text elements, and says so', async () => {
    const system = systemWith(PACKAGE);
    const failed = await deploy(
      planOf(PACKAGE, [...PACKAGE, ...forms(), ...report({ '001': 'REFUSED' })]),
      system,
    );
    expect(failed.outcome).toBe('failed');
    expect(failed.problems).toEqual([
      'PROG ZPROMO_REPORT: the text elements could not be written.',
    ]);
  });

  it('is refused over text elements the change did not start from', async () => {
    const base = [...PACKAGE, ...forms(), ...report({ '001': 'Campaign' })];
    const system = systemWith([...PACKAGE, ...forms(), ...report({ '001': 'By hand' })]);
    const refused = await deploy(
      planFrom(base, [...PACKAGE, ...forms(), ...report({ '001': 'Promotion' })]),
      system,
    );
    expect(refused.outcome).toBe('refused');
    expect(system.changes).toEqual([]);
  });

  it('needs a transport request for text elements alone', async () => {
    const base = [...PACKAGE, ...forms(), ...report({ '001': 'Campaign' })];
    const system = systemWith(base);
    system.recording.add('ZPROMO');
    const refused = await deploy(
      planFrom(base, [...PACKAGE, ...forms(), ...report({ '001': 'Promotion' })]),
      system,
    );
    expect(refused.outcome).toBe('refused');
    expect(system.changes).toEqual([]);
  });

  it('deletes an include only where a program of the revision used it', async () => {
    const base = [...PACKAGE, ...forms(), ...report({})];
    const used = systemWith(base);
    const done = await deploy(planFrom(base, [...PACKAGE, ...report({}, 'WRITE 1.')]), used);
    expect(done.outcome).toBe('deployed');
    expect(done.notes.join()).toContain('PROG ZPROMO_REPORT used it');
    expect(used.changes.at(-1)).toBe('delete PROG ZPROMO_FORMS');

    const unknown = systemWith(base);
    const refused = await deploy(planFrom(base, [...PACKAGE, ...report({})]), unknown);
    expect(refused.outcome).toBe('refused');
    expect(refused.problems.join()).toContain('keeps no list of the programs that use an include');
    expect(unknown.changes).toEqual([]);
  });
});

describe('a deployment of function groups', () => {
  const group = (modules: Record<string, string>, more: Parameters<typeof groupFiles>[1] = {}) => [
    ...PACKAGE,
    ...groupFiles('ZPROMO', { modules, ...more }),
  ];
  const caller = (module: string) => classFiles('ZCL_CALLER', `CALL FUNCTION '${module}'.`);

  it('creates the group, then its includes and modules, and activates them as one', async () => {
    const system = systemWith(PACKAGE);
    const head = group(
      { ZPROMO_READ: '  PERFORM read.' },
      { includes: { LZPROMOF01: 'FORM read.\nENDFORM.\n' }, symbols: { '001': 'Campaign' } },
    );
    const first = await deploy(planOf(PACKAGE, head), system);
    expect(first.problems).toEqual([]);
    expect(system.changes).toEqual([
      'create FUGR ZPROMO',
      'write FUGR ZPROMO include LZPROMOF01',
      'write FUGR ZPROMO include LZPROMOTOP',
      'write FUGR ZPROMO module ZPROMO_READ',
      'activate FUGR ZPROMO',
      'texts FUGR ZPROMO written',
    ]);
    expect((await deploy(planOf(PACKAGE, head), system)).outcome).toBe('unchanged');
  });

  it('deletes a module the change takes out, after the rest is active', async () => {
    const base = group({ ZPROMO_READ: '  a = 1.', ZPROMO_OLD: '  b = 1.' });
    const system = systemWith(base);
    const report = await deploy(planFrom(base, group({ ZPROMO_READ: '  a = 2.' })), system);
    expect(report.problems).toEqual([]);
    expect(results(report)).toEqual({ 'FUGR ZPROMO': 'changed' });
    expect(system.changes).toEqual([
      'write FUGR ZPROMO module ZPROMO_READ checked',
      'activate FUGR ZPROMO',
      'delete FUGR ZPROMO module ZPROMO_OLD',
      'activate FUGR ZPROMO',
    ]);
  });

  it('does not delete a module, or a group, that an object outside the revision calls', async () => {
    const base = [
      ...group({ ZPROMO_READ: '  a = 1.', ZPROMO_OLD: '  b = 1.' }),
      ...caller('ZPROMO_OLD'),
    ];
    const system = systemWith(base);
    const without = [...group({ ZPROMO_READ: '  a = 1.' }), ...caller('ZPROMO_OLD')];
    const part = await deploy(planFrom(base, without), system);
    expect(part.outcome).toBe('refused');
    expect(part.problems).toEqual([
      'The function module ZPROMO_OLD of FUGR ZPROMO cannot be deleted: CLAS ZCL_CALLER in the package ZPROMO uses it, and the revision does not change that object.',
    ]);
    const whole = await deploy(planFrom(base, [...PACKAGE, ...caller('ZPROMO_OLD')]), system);
    expect(whole.outcome).toBe('refused');
    expect(system.changes).toEqual([]);
  });

  it('takes out again what it added to a group, when the activation fails', async () => {
    const base = group({ ZPROMO_READ: '  a = 1.' });
    const system = systemWith(base);
    const report = await deploy(
      planFrom(base, group({ ZPROMO_READ: '  a = 1.', ZPROMO_NEW: '  SYNTAX ERROR' })),
      system,
    );
    expect(report.outcome).toBe('failed');
    expect(system.changes).toContain('delete FUGR ZPROMO module ZPROMO_NEW');
    expect(Object.keys((await system.state({ type: 'FUGR', name: 'ZPROMO' })).parts)).toEqual([
      'include LZPROMOTOP',
      'module ZPROMO_READ',
    ]);
  });

  it('finds the group in a request that records a module or an include alone', () => {
    const { objects, other } = objectsOfRequest({
      objects: [
        { type: 'REPS', name: 'LZPROMOF01', whole: false },
        { type: 'REPT', name: 'SAPLZPROMO', whole: false },
      ],
    });
    expect(objects).toEqual([{ type: 'FUGR', name: 'ZPROMO' }]);
    expect(other).toEqual([]);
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

  it('activates nothing when the system did not store a source as it was written', async () => {
    const base = [...PACKAGE, ...classFiles('ZCL_OLD', 'result = 1.')];
    const head = [
      ...PACKAGE,
      ...classFiles('ZCL_NEW', 'result = 2.'),
      ...classFiles('ZCL_OLD', 'result = 11.'),
    ];
    const system = systemWith(base);
    // The system answers that it wrote, and holds something else: an empty template.
    const create = system.create.bind(system);
    system.create = async (object, options) => {
      const outcome = await create(object, options);
      system.objects.get('CLAS ZCL_NEW')?.draft?.set('main', '*"* empty');
      return outcome;
    };
    const report = await deploy(planOf(base, head), system);
    expect(report.outcome).toBe('failed');
    expect(report.problems).toEqual([
      'CLAS ZCL_NEW: The system did not store the part main as it was written.',
    ]);
    expect(results(report)).toEqual({ 'CLAS ZCL_NEW': 'failed', 'CLAS ZCL_OLD': 'restored' });
    // Nothing of the revision was activated: the one activation puts the old class back.
    expect(system.changes).toEqual([
      'create CLAS ZCL_NEW',
      'write CLAS ZCL_OLD main checked',
      'delete CLAS ZCL_NEW',
      'write CLAS ZCL_OLD main',
      'activate CLAS ZCL_OLD',
    ]);
    expect(system.objects.get('CLAS ZCL_OLD')?.active?.get('main')).toContain('result = 1.');
    expect(report.checks).toEqual([]);
  });

  it('activates nothing when the system did not store values as they were written', async () => {
    const base = [...PACKAGE, ...domainFiles('ZPROMO_STATE', 'State', ['A'])];
    const head = [...PACKAGE, ...domainFiles('ZPROMO_STATE', 'State', ['A', 'B'])];
    const system = systemWith(base);
    // The system answers that it wrote, and wrote nothing.
    system.writeValues = async () => ({ ok: true });
    const report = await deploy(planOf(base, head), system);
    expect(report.outcome).toBe('failed');
    expect(report.problems).toEqual([
      'DOMA ZPROMO_STATE: The system did not store the values as they were written.',
    ]);
    expect(results(report)).toEqual({ 'DOMA ZPROMO_STATE': 'failed' });
    expect(system.objects.get('DOMA ZPROMO_STATE')?.activeValues).toMatchObject({
      value: { fixedValues: [{ low: 'A' }] },
    });
    expect(report.checks).toEqual([]);
  });

  it('takes back what it wrote when the connection to the system breaks while it writes', async () => {
    const base = [...PACKAGE, ...classFiles('ZCL_OLD', 'result = 1.')];
    const head = [
      ...PACKAGE,
      ...classFiles('ZCL_A', 'result = 1.'),
      ...classFiles('ZCL_B', 'result = 2.'),
      ...classFiles('ZCL_OLD', 'result = 11.'),
    ];
    const system = systemWith(base);
    const create = system.create.bind(system);
    system.create = async (object, options) => {
      if (object.name === 'ZCL_B') throw new Error('The connection was closed.');
      return create(object, options);
    };
    const report = await deploy(planOf(base, head), system);
    expect(report.outcome).toBe('failed');
    expect(report.problems).toEqual(['The deployment was interrupted: The connection was closed.']);
    expect(results(report)).toEqual({
      'CLAS ZCL_A': 'withdrawn',
      'CLAS ZCL_B': 'not-written',
      'CLAS ZCL_OLD': 'not-written',
    });
    expect(system.changes).toEqual(['create CLAS ZCL_A', 'delete CLAS ZCL_A']);
    expect(report.checks).toEqual([]);
  });

  it('says what stays in the system when the connection does not come back', async () => {
    const base = [...PACKAGE, ...classFiles('ZCL_OLD', 'result = 1.')];
    const head = [
      ...PACKAGE,
      ...classFiles('ZCL_A', 'result = 1.'),
      ...classFiles('ZCL_OLD', 'result = 11.'),
    ];
    const system = systemWith(base);
    // The activation breaks, and so does every call after it.
    let broken = false;
    const down = async (): Promise<never> => {
      broken = true;
      throw new Error('The connection was closed.');
    };
    system.activate = down;
    const remove = system.delete.bind(system);
    system.delete = async (ref, options) => (broken ? down() : remove(ref, options));
    const writePart = system.writePart.bind(system);
    system.writePart = async (object, part, options) =>
      broken ? down() : writePart(object, part, options);

    const report = await deploy(planOf(base, head), system);
    expect(report.outcome).toBe('failed');
    expect(report.problems).toEqual(['The deployment was interrupted: The connection was closed.']);
    // Neither is reported as taken back: both are in the system as this deployment wrote them.
    expect(results(report)).toEqual({ 'CLAS ZCL_A': 'draft', 'CLAS ZCL_OLD': 'draft' });
    expect(report.objects.find((object) => object.name === 'ZCL_A')?.messages).toEqual([
      'It was created by this deployment and could not be removed again: The connection was closed.',
    ]);
    expect(report.objects.find((object) => object.name === 'ZCL_OLD')?.messages).toEqual([
      'The system holds the version that was written. It is not active, and could not be put back: The connection was closed.',
    ]);
    expect(system.objects.get('CLAS ZCL_OLD')?.active?.get('main')).toContain('result = 1.');
  });

  it('says so when what it created cannot be removed again', async () => {
    const head = [
      ...PACKAGE,
      ...classFiles('ZCL_A', 'result = 1.'),
      ...classFiles('ZCL_B', 'REFUSED'),
    ];
    const system = systemWith(PACKAGE);
    system.undeletable.add('CLAS ZCL_A');
    const report = await deploy(planOf(PACKAGE, head), system);
    expect(report.outcome).toBe('failed');
    // Not withdrawn: the class is in the system, in a version that is not active.
    expect(results(report)).toEqual({ 'CLAS ZCL_A': 'draft', 'CLAS ZCL_B': 'failed' });
    expect(report.objects.find((object) => object.name === 'ZCL_A')?.messages).toEqual([
      'It was created by this deployment and could not be removed again: The object is locked.',
    ]);
    expect(system.objects.has('CLAS ZCL_A')).toBe(true);
    expect(system.objects.get('CLAS ZCL_A')?.activated).toBe(false);
  });

  it('says so when a source was put back and the system does not activate it again', async () => {
    const base = [...PACKAGE, ...classFiles('ZCL_OLD', 'result = 1.')];
    const head = [
      ...PACKAGE,
      ...classFiles('ZCL_OLD', 'result = 2.'),
      ...classFiles('ZCL_NEW', 'SYNTAX ERROR'),
    ];
    const system = systemWith(base);
    const activate = system.activate.bind(system);
    let activations = 0;
    system.activate = async (refs) => {
      activations += 1;
      return activations > 1
        ? { ok: false, message: 'The object is  locked\nby another user.', objects: [] }
        : activate(refs);
    };
    const report = await deploy(planOf(base, head), system);
    expect(results(report)).toEqual({ 'CLAS ZCL_NEW': 'failed', 'CLAS ZCL_OLD': 'draft' });
    expect(report.objects.find((object) => object.name === 'ZCL_OLD')?.messages).toEqual([
      'Its source was put back as it was, but the system lists it as not active: The object is locked by another user.',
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

  it('says what is in the system when the connection breaks after the activation', async () => {
    const base = [...PACKAGE, ...classFiles('ZCL_OLD', 'result = 1.')];
    const head = [
      ...PACKAGE,
      ...classFiles('ZCL_NEW', 'result = 2.'),
      ...classFiles('ZCL_OLD', 'result = 11.'),
    ];
    const system = systemWith(base);
    const activate = system.activate.bind(system);
    const inactive = system.inactive.bind(system);
    let activated = false;
    system.activate = async (refs) => {
      activated = true;
      return activate(refs);
    };
    system.inactive = async () => {
      if (activated) throw new Error('The connection was closed.');
      return inactive();
    };
    const report = await deploy(planOf(base, head), system);
    expect(report.outcome).toBe('failed');
    expect(report.problems).toEqual(['The deployment was interrupted: The connection was closed.']);
    // Activated, and nothing is taken back after that.
    expect(system.changes).toEqual([
      'create CLAS ZCL_NEW',
      'write CLAS ZCL_OLD main checked',
      'activate CLAS ZCL_NEW, CLAS ZCL_OLD',
    ]);
    // Not reported as not written: both are in the system, and nobody read them again.
    expect(results(report)).toEqual({ 'CLAS ZCL_NEW': 'failed', 'CLAS ZCL_OLD': 'failed' });
    expect(report.objects.map((object) => object.messages)).toEqual([
      [
        'It was written, and the system reported the activation as done. Whether the active version is the one that was written could not be read.',
      ],
      [
        'It was written, and the system reported the activation as done. Whether the active version is the one that was written could not be read.',
      ],
    ]);
    expect(report.checks).toEqual([]);
  });

  it('reports technical settings the system refused or did not keep', async () => {
    const table = (dataClass: string) => [
      ...PACKAGE,
      ...tableFiles('ZPROMO_A', { settings: { TABKAT: '1', TABART: dataClass, BUFALLOW: 'N' } }),
    ];
    const system = systemWith(PACKAGE);
    const report = await deploy(planOf(PACKAGE, table('REFUSED')), system);
    expect(report.outcome).toBe('failed');
    expect(report.problems).toEqual([
      'TABL ZPROMO_A: the technical settings could not be written.',
    ]);
    expect(results(report)).toEqual({ 'TABL ZPROMO_A': 'failed' });
    expect(report.objects[0]?.messages).toEqual([
      'The technical settings could not be written: The data class is not known.',
    ]);
    // The table itself is active: an activation is not taken back.
    expect(system.objects.get('TABL ZPROMO_A')?.activated).toBe(true);
    expect(report.checks).toEqual([]);

    // The system answers that it wrote them, and holds what it held.
    const forgetful = systemWith(PACKAGE);
    forgetful.writeSettings = async () => ({ ok: true });
    const second = await deploy(planOf(PACKAGE, table('APPL1')), forgetful);
    expect(second.outcome).toBe('failed');
    expect(second.objects[0]?.messages).toEqual([
      'The technical settings could not be written: The system did not keep them as written.',
    ]);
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

  it('are not carried out when the list of users is cut when it is asked for again', async () => {
    const base = [...PACKAGE, ...classFiles('ZCL_USED', 'result = 1.'), ...tableFiles('ZPROMO_A')];
    const head = [...PACKAGE, ...tableFiles('ZPROMO_A', { field: 'KEY' })];
    const system = systemWith(base);
    // The list is whole before the deployment writes, and cut after its activation.
    const activate = system.activate.bind(system);
    system.activate = async (refs) => {
      const outcome = await activate(refs);
      system.cutUsers = true;
      return outcome;
    };
    const report = await deploy(planOf(base, head), system);
    expect(report.outcome).toBe('failed');
    expect(report.problems).toEqual([
      'CLAS ZCL_USED was not deleted: the system returned only a part of the list of objects that use it.',
    ]);
    expect(results(report)).toEqual({ 'TABL ZPROMO_A': 'changed', 'CLAS ZCL_USED': 'not-deleted' });
    expect(system.changes).not.toContain('delete CLAS ZCL_USED');
  });

  it('are not carried out for what an object outside the revision uses by then', async () => {
    const base = [...PACKAGE, ...classFiles('ZCL_USED', 'result = 1.'), ...tableFiles('ZPROMO_A')];
    const head = [...PACKAGE, ...tableFiles('ZPROMO_A', { field: 'KEY' })];
    const system = systemWith(base);
    // Nobody uses the class before the deployment writes. While it writes, someone starts to.
    const users = system.users.bind(system);
    let asked = 0;
    system.users = async (ref) => {
      asked += 1;
      return asked > 1
        ? { users: [{ type: 'CLAS', name: 'ZCL_OTHER', package: 'ZOTHER' }], complete: true }
        : users(ref);
    };
    const report = await deploy(planOf(base, head), system);
    expect(report.outcome).toBe('failed');
    expect(report.problems).toEqual([
      'CLAS ZCL_USED was not deleted: CLAS ZCL_OTHER still use it.',
    ]);
    expect(results(report)).toEqual({ 'TABL ZPROMO_A': 'changed', 'CLAS ZCL_USED': 'not-deleted' });
    expect(system.changes).not.toContain('delete CLAS ZCL_USED');
  });

  it('are not believed until the object is read as gone', async () => {
    const base = [...PACKAGE, ...classFiles('ZCL_GONE', 'result = 0.')];
    const system = systemWith(base);
    // The system answers that it deleted, and still has the class.
    system.delete = async () => ({ ok: true });
    const report = await deploy(planOf(base, PACKAGE), system);
    expect(report.outcome).toBe('failed');
    expect(report.problems).toEqual(['CLAS ZCL_GONE is still in the system after its deletion.']);
    expect(results(report)).toEqual({ 'CLAS ZCL_GONE': 'failed' });
    expect(report.objects[0]?.messages).toEqual([
      'The system reported it as deleted, and still has it.',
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
        { type: 'REPS', name: 'ZORDER_REPORT', whole: false },
        { type: 'REPT', name: 'ZORDER_REPORT', whole: false },
        { type: 'DEVC', name: 'zorders', whole: true },
      ],
    });
    expect(objects).toEqual([
      { type: 'CLAS', name: 'ZCL_ORDER' },
      { type: 'CLAS', name: 'ZCL_TAX' },
      { type: 'MSAG', name: 'ZORDERS' },
      { type: 'TABL', name: 'ZORDER_ITEM' },
      { type: 'PROG', name: 'ZORDER_REPORT' },
      { type: 'DEVC', name: 'ZORDERS' },
    ]);
    expect(other).toEqual([]);
  });

  it('names an entry it cannot tell the object of, so that nobody takes it for checked', () => {
    const { objects, other } = objectsOfRequest({
      objects: [
        // A single function module: the request does not say which function group it is in.
        { type: 'FUNC', name: 'Z_ORDER_TOTAL', whole: false },
        { type: 'TABU', name: 'ZORDER_CUST', whole: true },
      ],
    });
    // Table contents are an entry of their own kind: there is an object to name, and no check for it.
    expect(objects).toEqual([{ type: 'TABU', name: 'ZORDER_CUST' }]);
    expect(other).toEqual(['LIMU FUNC Z_ORDER_TOTAL']);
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

describe('a deployment that is told to stop', () => {
  const STOPPED = 'The deployment was stopped: the step was cancelled, or its time was over.';

  it('writes nothing when it is told before it wrote', async () => {
    const base = [...PACKAGE, ...classFiles('ZCL_A', 'result = 1.')];
    const system = systemWith(base);
    const report = await deploy(
      planOf(base, [...PACKAGE, ...classFiles('ZCL_A', 'result = 2.')]),
      system,
      { signal: AbortSignal.abort() },
    );
    expect(report.outcome).toBe('refused');
    expect(report.problems).toEqual([`${STOPPED} Nothing was written.`]);
    expect(system.calls).toEqual(['inactive']);
  });

  it('stops between two objects and takes back what it wrote, on calls that still go through', async () => {
    const base = [...PACKAGE, ...classFiles('ZCL_B', 'result = 1.')];
    const head = [
      ...PACKAGE,
      ...classFiles('ZCL_A', 'result = 1.'),
      ...classFiles('ZCL_B', 'result = 2.'),
      ...classFiles('ZCL_C', 'result = 3.'),
    ];
    const system = systemWith(base);
    // The step is cancelled while the second object is written.
    const stop = new AbortController();
    const writePart = system.writePart.bind(system);
    system.writePart = async (object, part, options) => {
      const outcome = await writePart(object, part, options);
      stop.abort();
      return outcome;
    };

    const report = await deploy(planOf(base, head), system, { signal: stop.signal });
    expect(report.outcome).toBe('failed');
    expect(report.problems).toEqual([
      `${STOPPED} What it had written was taken back as far as the objects say.`,
    ]);
    expect(results(report)).toEqual({
      'CLAS ZCL_A': 'withdrawn',
      'CLAS ZCL_B': 'restored',
      'CLAS ZCL_C': 'not-written',
    });
    expect(system.changes).toEqual([
      'create CLAS ZCL_A',
      'write CLAS ZCL_B main checked',
      // The third object is not begun. What was written is taken back.
      'delete CLAS ZCL_A',
      'write CLAS ZCL_B main',
      'activate CLAS ZCL_B',
    ]);
    expect(system.objects.has('CLAS ZCL_A')).toBe(false);
    expect(system.objects.get('CLAS ZCL_B')?.active?.get('main')).toContain('result = 1.');
    expect(await system.inactive()).toEqual([]);
    expect(report.checks).toEqual([]);
  });

  it('stops before the activation at the latest', async () => {
    const base = [...PACKAGE, ...classFiles('ZCL_A', 'result = 1.')];
    const system = systemWith(base);
    const stop = new AbortController();
    const writePart = system.writePart.bind(system);
    system.writePart = async (object, part, options) => {
      const outcome = await writePart(object, part, options);
      stop.abort();
      return outcome;
    };
    const report = await deploy(
      planOf(base, [...PACKAGE, ...classFiles('ZCL_A', 'result = 2.')]),
      system,
      { signal: stop.signal },
    );
    expect(report.outcome).toBe('failed');
    expect(results(report)).toEqual({ 'CLAS ZCL_A': 'restored' });
    // The one activation is that of the version that was put back.
    expect(system.changes).toEqual([
      'write CLAS ZCL_A main checked',
      'write CLAS ZCL_A main',
      'activate CLAS ZCL_A',
    ]);
    expect(system.objects.get('CLAS ZCL_A')?.active?.get('main')).toContain('result = 1.');
  });

  it('goes on to its end once it activated, and leaves only the checks out', async () => {
    const base = [
      ...PACKAGE,
      ...classFiles('ZCL_A', 'result = 1.'),
      ...classFiles('ZCL_OLD', 'result = 0.'),
    ];
    const head = [...PACKAGE, ...classFiles('ZCL_A', 'result = 2.')];
    const system = systemWith(base);
    const stop = new AbortController();
    const activate = system.activate.bind(system);
    system.activate = async (refs) => {
      const outcome = await activate(refs);
      stop.abort();
      return outcome;
    };
    const report = await deploy(planOf(base, head), system, {
      signal: stop.signal,
      checks: { syntax: true, unitTests: true, atc: true },
    });
    // The system has changed for everyone: the report says what it holds, and the deletion
    // that belongs to the revision is carried out.
    expect(report.outcome).toBe('deployed');
    expect(results(report)).toEqual({ 'CLAS ZCL_A': 'changed', 'CLAS ZCL_OLD': 'deleted' });
    expect(checks(report)).toEqual([
      'syntax ZCL_A: not-run',
      'unit-tests ZCL_A: not-run',
      'atc ZCL_A: not-run',
    ]);
    expect(report.checks[0]?.reason).toBe('The step ended before the check ran.');
    expect(system.calls.some((call) => /^(syntax|unit tests|atc) /.test(call))).toBe(false);
  });
});

describe('a deployment over a version of an object the change did not start from', () => {
  const v1 = [...PACKAGE, ...classFiles('ZCL_A', 'result = 1.')];
  const v2 = [...PACKAGE, ...classFiles('ZCL_A', 'result = 2.')];
  const other = [...PACKAGE, ...classFiles('ZCL_A', 'result = 99.')];
  const REFUSED =
    'The system holds CLAS ZCL_A in a version that is neither the one this change started from nor the one it brings, and the deployment would write over it. If another change was deployed since the branch started, update the branch from its target and have the change approved again. If the object was changed in the system directly, bring that version into git first, or take what was done there over into the change.';

  it('is refused before anything is written', async () => {
    const system = systemWith(other);
    const report = await deploy(planFrom(v1, v2), system);
    expect(report.outcome).toBe('refused');
    expect(report.problems).toEqual([REFUSED]);
    expect(results(report)).toEqual({ 'CLAS ZCL_A': 'not-written' });
    expect(report.objects[0]?.messages).toEqual([
      'The system holds a version of it that this change did not start from, and that the change does not contain.',
    ]);
    expect(system.changes).toEqual([]);
    // A plan that does not say what the change started from is carried out as before.
    expect((await deploy(planOf(v1, v2), systemWith(other))).outcome).toBe('deployed');
  });

  it('is carried out when the system holds what the change started from, or what it brings', async () => {
    const started = systemWith(v1);
    expect((await deploy(planFrom(v1, v2), started)).outcome).toBe('deployed');
    expect((await deploy(planFrom(v1, v2), started)).outcome).toBe('unchanged');
  });

  it('is not refused for the layout of a source alone', async () => {
    const system = systemWith(v1);
    const stored = system.objects.get('CLAS ZCL_A')?.active as Map<string, string>;
    // As an editor leaves it: blanks at the end of lines, and no line end after the last line.
    stored.set(
      'main',
      (stored.get('main') as string)
        .split('\n')
        .map((line) => `${line}  `)
        .join('\n')
        .trimEnd(),
    );
    const report = await deploy(planFrom(v1, v2), system);
    expect(report.problems).toEqual([]);
    expect(report.outcome).toBe('deployed');
  });

  it('is carried out when the branch took in the version the system holds', async () => {
    // Another change was deployed since the branch started, and the branch was updated from
    // its target: the system holds what the target had then.
    const system = systemWith(other);
    expect((await deploy(planFrom(v1, v2), system)).outcome).toBe('refused');
    expect((await deploy(planFrom(v1, v2, [other]), system)).outcome).toBe('deployed');
  });

  it('is carried out when the change contains what was done in the system', async () => {
    const hotfix = classFiles('ZCL_A', 'result = 1.\n    result = result + 5. " hotfix');
    const system = systemWith([...PACKAGE, ...hotfix]);
    const without = await deploy(planFrom(v1, v2), system);
    expect(without.outcome).toBe('refused');

    const taken = [
      ...PACKAGE,
      ...classFiles(
        'ZCL_A',
        'result = 1.\n    result = result + 5. " hotfix\n    result = result * 2.',
      ),
    ];
    const report = await deploy(planFrom(v1, taken), system);
    expect(report.problems).toEqual([]);
    expect(report.outcome).toBe('deployed');
  });

  it('looks at the parts it writes only, and takes a part nobody wrote for none', async () => {
    const tested = [
      ...PACKAGE,
      ...classFiles('ZCL_A', 'result = 1.', {
        testclasses: 'CLASS ltc DEFINITION FOR TESTING. ENDCLASS.',
      }),
    ];
    // The system gives a part nobody wrote a line of its own; git has no file for it.
    expect((await deploy(planFrom(v1, tested), systemWith(v1))).outcome).toBe('deployed');

    // Tests someone wrote in the system, which git never had, would be lost.
    const system = systemWith([
      ...PACKAGE,
      ...classFiles('ZCL_A', 'result = 1.', {
        testclasses: 'CLASS ltc_theirs DEFINITION FOR TESTING. ENDCLASS.',
      }),
    ]);
    const report = await deploy(planFrom(v1, tested), system);
    expect(report.outcome).toBe('refused');
    expect(system.changes).toEqual([]);

    // The main source differs in the system and is not written: nothing of it is lost.
    const elsewhere = systemWith([
      ...PACKAGE,
      ...classFiles('ZCL_A', 'result = 1.', { testclasses: '" tests' }),
    ]);
    const base = [...PACKAGE, ...classFiles('ZCL_A', 'result = 1.', { testclasses: '" tests' })];
    const head = [...PACKAGE, ...classFiles('ZCL_A', 'result = 1.', { testclasses: '" more' })];
    expect((await deploy(planFrom(base, head), elsewhere)).outcome).toBe('deployed');
  });

  it('is refused for an object that is written as values, and for an object that is deleted', async () => {
    const base = [
      ...PACKAGE,
      ...domainFiles('ZPROMO_STATE', 'State', ['A']),
      ...classFiles('ZCL_OLD', 'result = 1.'),
    ];
    const head = [...PACKAGE, ...domainFiles('ZPROMO_STATE', 'State', ['A', 'C'])];
    // Someone added a value to the domain and changed the class that is to go.
    const system = systemWith([
      ...PACKAGE,
      ...domainFiles('ZPROMO_STATE', 'State', ['A', 'B']),
      ...classFiles('ZCL_OLD', 'result = 7.'),
    ]);
    const report = await deploy(planFrom(base, head), system);
    expect(report.outcome).toBe('refused');
    expect(report.problems).toHaveLength(1);
    expect(report.problems[0]).toMatch(
      /^The system holds DOMA ZPROMO_STATE, CLAS ZCL_OLD in a version/,
    );
    expect(results(report)).toEqual({
      'DOMA ZPROMO_STATE': 'not-written',
      'CLAS ZCL_OLD': 'not-deleted',
    });
    expect(system.changes).toEqual([]);

    const asStarted = systemWith(base);
    const done = await deploy(planFrom(base, head), asStarted);
    expect(done.outcome).toBe('deployed');
    expect(results(done)).toEqual({ 'DOMA ZPROMO_STATE': 'changed', 'CLAS ZCL_OLD': 'deleted' });
  });

  it('writes over an object that is new in the change and in the system already, and says so', async () => {
    const system = systemWith(other);
    const report = await deploy(planFrom(PACKAGE, v2), system);
    expect(report.outcome).toBe('deployed');
    expect(report.notes).toEqual([
      'CLAS ZCL_A: the system holds an object of that name already, and the revisions the change started from do not have it. It is written over.',
    ]);
  });
});

describe('a deployment of an approved change as a later revision holds it', () => {
  const body = (...lines: string[]) => lines.join('\n    ');
  const files = (...lines: string[]) => [...PACKAGE, ...classFiles('ZCL_A', body(...lines))];
  const base = files('a = 1.', 'b = 1.', 'c = 1.');
  const approved = files('a = 2.', 'b = 1.', 'c = 1.');
  const theirs = files('a = 1.', 'b = 1.', 'c = 3.');
  const both = files('a = 2.', 'b = 1.', 'c = 3.');

  it('is carried out where it brings the approved change and nothing else', async () => {
    const system = systemWith(theirs);
    expect((await deploy(planFrom(base, approved), system)).outcome).toBe('refused');
    const report = await deploy(planOnTop(base, approved, both), system);
    expect(report.problems).toEqual([]);
    expect(report).toMatchObject({ outcome: 'deployed', unexpected: [], notApproved: [] });
    const main = system.objects.get('CLAS ZCL_A')?.active?.get('main');
    expect(main).toContain('a = 2.');
    expect(main).toContain('c = 3.');
  });

  it('is refused where the later revision holds a change that is not in the system', async () => {
    const system = systemWith(base);
    const report = await deploy(planOnTop(base, approved, both), system);
    expect(report).toMatchObject({
      outcome: 'refused',
      unexpected: [],
      notApproved: [{ type: 'CLAS', name: 'ZCL_A' }],
    });
    expect(report.problems).toEqual([
      'The revision holds more of CLAS ZCL_A than the approved change and what the system holds.',
    ]);
    expect(system.changes).toEqual([]);
  });

  it('is refused where the system holds what the later revision does not', async () => {
    const system = systemWith(files('a = 1.', 'b = 9.', 'c = 1.'));
    const report = await deploy(planOnTop(base, approved, both), system);
    expect(report.outcome).toBe('refused');
    expect(report.unexpected).toEqual([{ type: 'CLAS', name: 'ZCL_A' }]);
    expect(system.changes).toEqual([]);
  });

  it('is refused where the later revision took a part of the approved change back', async () => {
    const report = await deploy(planOnTop(base, approved, theirs), systemWith(theirs));
    // The system holds all of it already, so nothing is written: that is no refusal.
    expect(report.outcome).toBe('unchanged');
    const more = files('a = 2.', 'b = 2.', 'c = 1.');
    const half = files('a = 2.', 'b = 1.', 'c = 3.');
    const partly = await deploy(planOnTop(base, more, half), systemWith(theirs));
    expect(partly.outcome).toBe('refused');
    expect(partly.notApproved).toEqual([{ type: 'CLAS', name: 'ZCL_A' }]);
  });

  it('is refused for a new object, or one written as values, that is not as approved', async () => {
    const created = [...PACKAGE, ...classFiles('ZCL_A', 'a = 1.')];
    const grown = [...PACKAGE, ...classFiles('ZCL_A', body('a = 1.', 'b = 1.'))];
    const system = systemWith(PACKAGE);
    expect((await deploy(planOnTop(PACKAGE, created, grown), system)).outcome).toBe('refused');
    expect(system.changes).toEqual([]);
    expect((await deploy(planOnTop(PACKAGE, created, created), system)).outcome).toBe('deployed');

    const states = (...values: string[]) => [
      ...PACKAGE,
      ...domainFiles('ZPROMO_STATE', 'State', values),
    ];
    const values = await deploy(
      planOnTop(states('A'), states('A', 'B'), states('A', 'B', 'C')),
      systemWith(states('A')),
    );
    expect(values.outcome).toBe('refused');
    expect(values.notApproved).toEqual([{ type: 'DOMA', name: 'ZPROMO_STATE' }]);
  });

  it('counts a line that both changes add', () => {
    // Both add a method: the line that ends it is in each of them.
    const from = 'METHOD a.\nENDMETHOD.';
    const mine = 'METHOD a.\nENDMETHOD.\nMETHOD b.\nENDMETHOD.';
    const other = 'METHOD a.\nENDMETHOD.\nMETHOD c.\nENDMETHOD.';
    const merged = `${mine}\nMETHOD c.\nENDMETHOD.`;
    expect(bringsOnly({ from, to: mine }, other, merged)).toBe(true);
    expect(bringsOnly({ from, to: mine }, from, merged)).toBe(false);
    // A line that is taken away has to be one the change takes away.
    expect(bringsOnly({ from: 'a\nb', to: 'a\nb\nc' }, 'a\nb', 'a\nb\nc')).toBe(true);
    expect(bringsOnly({ from: 'a\nb', to: 'a\nb\nc' }, 'a\nb\nd', 'a\nb\nc')).toBe(false);
  });
});

describe('checks that are told to stop', () => {
  it('report what did not run as that', async () => {
    const system = systemWith([...PACKAGE, ...classFiles('ZCL_A', 'result = 1.')]);
    system.calls.length = 0;
    const reports = await checkObjects(
      system,
      [{ type: 'CLAS', name: 'ZCL_A' }],
      { syntax: true, unitTests: true, atc: true },
      () => true,
      AbortSignal.abort(),
    );
    expect(reports.map((report) => `${report.check} ${report.status}`)).toEqual([
      'syntax not-run',
      'unit-tests not-run',
      'atc not-run',
    ]);
    expect(system.calls).toEqual([]);
  });
});
