/**
 * The check of what the transport requests of a feature hold (requirements COD-18, D65), with
 * stand-ins for Cloud ALM and for the development system.
 */

import { join } from 'node:path';
import type { AbapSystemPort, DeployObject } from '@ecf/abap-deploy';
import type { WorkItem } from '@ecf/core';
import { beforeEach, describe, expect, it } from 'vitest';
import { FakeSystem } from '../../packages/abap-deploy/test/fake-system.ts';
import { CheckSteps } from '../../srv/checks/checks.ts';
import { OfflineCheckExecutor } from '../../srv/checks/offline-check.ts';
import {
  setDeploymentTarget,
  setStepExecutor,
  setTemplateSource,
  setWorkItemPort,
} from '../../srv/ports.ts';
import { readAllProjects } from '../../srv/reading/reader.ts';
import { handleTransitions } from '../../srv/runs/transitions.ts';
import { SystemCheckExecutor } from '../../srv/systems/system-check.ts';
import type { TransportCheckRecord } from '../../srv/systems/transport-check.ts';
import { FolderTemplates } from '../../srv/templates/source.ts';
import { FakeWorkItems } from './fake-work-items.ts';
import { as, backend } from './support.ts';

const port = new FakeWorkItems();
setWorkItemPort(port);
const { test, sql } = backend();
const { POST, GET } = test;
const ADMIN = '/odata/v4/admin';
const RUNS = '/odata/v4/run';

const portOf = (system: FakeSystem): AbapSystemPort => ({ label: 'DEV', open: async () => system });

/** A class as the system holds it, with the main source and the tests given. */
const classOf = (name: string, main = '', tests = ''): DeployObject => ({
  type: 'CLAS',
  name,
  package: 'ZORDERS',
  description: name,
  definition: {
    kind: 'source',
    layout: 'kept',
    parts: [
      { part: 'main', source: `CLASS ${name} DEFINITION PUBLIC.\nENDCLASS.\n${main}\n` },
      { part: 'testclasses', source: tests },
    ],
  },
});
const WITH_TEST = 'CLASS ltc DEFINITION FOR TESTING.\nENDCLASS.\n';

interface Run {
  ID: string;
  status: string;
  detail: string | null;
  endDetail: string | null;
}

let system: FakeSystem;
let counter = 0;
/**
 * A project with a development system and the delivered template, and a feature that is set to
 * "Successfully Tested". Returns the run when it has ended.
 */
async function check(transports: { id: string; origin: 'assigned' | 'reference' }[]) {
  counter += 1;
  const projectId = `00000000-0000-0000-0016-${String(counter).padStart(12, '0')}`;
  port.projects.set(projectId, { id: projectId, name: `Project ${counter}` });
  await POST(`${ADMIN}/connectProject`, { projectId }, as('system-admin'));
  await POST(
    `${ADMIN}/Projects('${projectId}')/nameSapSystem`,
    { system: 'DEV', role: 'development' },
    as('system-admin'),
  );
  const feature: WorkItem = {
    kind: 'feature',
    id: `${projectId.slice(0, 24)}f${String(counter).padStart(3, '0')}${projectId.slice(28)}`,
    projectId,
    type: 'CALMFEAT',
    displayId: `6-${counter}`,
    changedAt: `2026-12-22T10:00:${String(counter % 60).padStart(2, '0')}.000000Z`,
    fields: { title: `Feature ${counter}`, status: 'IN_TESTING', tags: [] },
  };
  port.put(feature);
  port.transports.set(feature.id, transports);
  await readAllProjects(port);
  await POST(
    '/odata/v4/template/activate',
    { project: projectId, template: 'feature-check' },
    as('process-admin'),
  );
  port.put({
    ...feature,
    fields: { ...feature.fields, status: 'SUCCESSFULLY_TESTED' },
    changedAt: `2026-12-22T11:00:${String(counter % 60).padStart(2, '0')}.000000Z`,
  });
  await readAllProjects(port);
  await handleTransitions(port);
  const deadline = Date.now() + 10_000;
  for (;;) {
    const { data } = await GET(`${RUNS}/Runs?$filter=workItem eq '${feature.id}'`, as('viewer'));
    const [run] = data.value as Run[];
    if (run && ['completed', 'stopped', 'failed'].includes(run.status)) {
      const kept = await sql(
        `SELECT content FROM ecf_Artifacts WHERE run_ID = '${run.ID}' AND kind = 'transport-check'`,
      );
      const record =
        kept.rows.length === 0
          ? undefined
          : (JSON.parse(kept.rows[0].content) as TransportCheckRecord);
      return {
        run: (await GET(`${RUNS}/Runs(${run.ID})`, as('viewer'))).data as Run,
        record,
        feature,
      };
    }
    if (Date.now() > deadline) throw new Error(`The run of ${feature.displayId} did not end.`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

beforeEach(() => {
  // The templates ECF delivers, as an installation has them.
  setTemplateSource(new FolderTemplates(join(import.meta.dirname, '..', '..', 'templates')));
  setStepExecutor('check', new CheckSteps(new OfflineCheckExecutor(), new SystemCheckExecutor()));
  system = new FakeSystem();
  system.recording.add('ZORDERS');
  setDeploymentTarget('DEV', { role: 'development', system: portOf(system) });
  system.calls.length = 0;
});

/** Puts an object into the system and into a request, whole or as parts of it. */
function held(object: DeployObject, request: string, parts = false) {
  system.seed(object);
  if (!system.requests.has(request)) system.open(request, 'DEVELOPER');
  system.held.set(`${object.type} ${object.name}`, request);
  if (parts) system.inParts.add(`${object.type} ${object.name}`);
}

describe('the check when a feature is set to "Successfully Tested"', () => {
  it('reads the transport requests of the feature, checks what they hold in the development system, and passes', async () => {
    held(classOf('ZCL_ORDER', '', WITH_TEST), 'DEVK900001');
    held(classOf('ZCL_TAX', '', WITH_TEST), 'DEVK900002', true);
    const second = system.requests.get('DEVK900002');
    if (second) second.released = true;
    const { run, record } = await check([
      { id: 'DEVK900001', origin: 'assigned' },
      { id: 'DEVK900002', origin: 'reference' },
    ]);
    expect(run.status).toBe('completed');
    expect(record).toMatchObject({
      system: 'DEV',
      outcome: 'passed',
      transports: [
        { id: 'DEVK900001', origin: 'assigned', found: true, owner: 'DEVELOPER', released: false },
        { id: 'DEVK900002', origin: 'reference', found: true, released: true },
      ],
      objects: [
        { object: 'CLAS ZCL_ORDER', transports: ['DEVK900001'], state: 'checked' },
        // Recorded as a method of the class: the class is what is checked.
        { object: 'CLAS ZCL_TAX', transports: ['DEVK900002'], state: 'checked' },
      ],
      notChecked: [],
      findings: [],
    });
    expect(record?.checks.map((entry) => `${entry.check} ${entry.object} ${entry.status}`)).toEqual(
      [
        'syntax CLAS ZCL_ORDER passed',
        'syntax CLAS ZCL_TAX passed',
        'unit-tests CLAS ZCL_ORDER passed',
        'unit-tests CLAS ZCL_TAX passed',
        'atc CLAS ZCL_ORDER passed',
        'atc CLAS ZCL_TAX passed',
      ],
    );
    // Nothing was written to the system.
    expect(system.changes).toEqual([]);
  });

  it('blocks and ends the run when the ATC or a unit test finds an error, with the finding at its object', async () => {
    held(classOf('ZCL_ORDER', '" ATC FINDING', WITH_TEST), 'DEVK900001');
    held(classOf('ZCL_TAX', '', `${WITH_TEST}" FAILS\n`), 'DEVK900001');
    const { run, record } = await check([{ id: 'DEVK900001', origin: 'assigned' }]);
    expect(run.status).toBe('stopped');
    expect(record?.outcome).toBe('blocked');
    expect(record?.findings).toEqual([
      {
        severity: 'error',
        check: 'unit-tests',
        object: 'CLAS ZCL_TAX',
        path: null,
        line: null,
        message: 'Expected 1, was 2.',
      },
      {
        severity: 'error',
        check: 'atc',
        object: 'CLAS ZCL_ORDER',
        path: null,
        line: null,
        message: 'Use of an API that is not released.',
      },
    ]);
  });

  it('is shown on the page of the feature: the result, the requests and the findings', async () => {
    held(classOf('ZCL_ORDER', '" ATC FINDING', WITH_TEST), 'DEVK900001');
    const { run, feature } = await check([
      { id: 'DEVK900001', origin: 'assigned' },
      { id: 'DEVK999999', origin: 'reference' },
    ]);
    const page = JSON.parse(
      (await GET(`${RUNS}/Features('${feature.id}')/page()`, as('viewer'))).data.value as string,
    );
    expect(page.check).toMatchObject({
      run: run.ID,
      outcome: 'blocked',
      title: 'Blocked: 1 object(s) of 2 transport request(s) checked in DEV, 2 error(s)',
      system: 'DEV',
      transports: [
        { id: 'DEVK900001', origin: 'assigned', found: true, owner: 'DEVELOPER', released: false },
        { id: 'DEVK999999', origin: 'reference', found: false, owner: null, released: null },
      ],
      notChecked: [],
    });
    expect(page.check.findings.map((finding: { check: string }) => finding.check)).toEqual([
      'transport',
      'atc',
    ]);
    // A feature that was never checked shows none.
    port.put({
      ...feature,
      id: feature.id.replace(/f/, 'e'),
      displayId: '6-900',
      fields: { ...feature.fields, status: 'IN_TESTING' },
      changedAt: '2026-12-22T13:00:00.000000Z',
    });
    await readAllProjects(port);
    const other = JSON.parse(
      (await GET(`${RUNS}/Features('${feature.id.replace(/f/, 'e')}')/page()`, as('viewer'))).data
        .value as string,
    );
    expect(other.check).toBeNull();
  });

  it('blocks when the feature names a request the system does not have', async () => {
    held(classOf('ZCL_ORDER', '', WITH_TEST), 'DEVK900001');
    const { run, record } = await check([
      { id: 'DEVK900001', origin: 'assigned' },
      { id: 'DEVK999999', origin: 'reference' },
    ]);
    expect(run.status).toBe('stopped');
    expect(record?.transports[1]).toMatchObject({ id: 'DEVK999999', found: false, released: null });
    expect(record?.findings.map((finding) => finding.message)).toEqual([
      'The feature names the transport request DEVK999999, and DEV has no request of that number: what it holds cannot be checked.',
    ]);
    // What the other request holds was checked all the same.
    expect(record?.objects).toEqual([
      { object: 'CLAS ZCL_ORDER', transports: ['DEVK900001'], state: 'checked' },
    ]);
  });

  it('does not pass a feature without a transport request, or with requests that hold nothing to check', async () => {
    const none = await check([]);
    expect(none.run.status).toBe('stopped');
    expect(none.record).toMatchObject({ outcome: 'incomplete', transports: [], objects: [] });
    expect(none.record?.notes).toEqual([
      'The feature names no transport request in Cloud ALM, and ECF knows of none for it: there was nothing to check.',
    ]);

    system.open('DEVK900003', 'DEVELOPER');
    const empty = await check([{ id: 'DEVK900003', origin: 'assigned' }]);
    expect(empty.record).toMatchObject({ outcome: 'incomplete', objects: [] });
    expect(empty.record?.notes).toEqual([
      'The transport requests of the feature hold no object ECF could check.',
    ]);
  });

  it('says of an object that is in a request and no longer in the system that it was deleted', async () => {
    held(classOf('ZCL_ORDER', '', WITH_TEST), 'DEVK900001');
    held(classOf('ZCL_GONE'), 'DEVK900001');
    system.objects.delete('CLAS ZCL_GONE');
    const { run, record } = await check([{ id: 'DEVK900001', origin: 'assigned' }]);
    expect(run.status).toBe('completed');
    expect(record?.objects).toEqual([
      { object: 'CLAS ZCL_ORDER', transports: ['DEVK900001'], state: 'checked' },
      { object: 'CLAS ZCL_GONE', transports: ['DEVK900001'], state: 'not-there' },
    ]);
    expect(record?.notes).toEqual([
      'CLAS ZCL_GONE is in DEVK900001 and not in DEV: it was deleted, and the request carries the deletion on.',
    ]);
    expect(record?.checks.every((entry) => entry.object !== 'CLAS ZCL_GONE')).toBe(true);
  });

  it('says what the requests hold and it did not check: other kinds of objects, and entries without an object', async () => {
    held(classOf('ZCL_ORDER', '', WITH_TEST), 'DEVK900001');
    // The contents of a table, and a package: no code to check in either.
    system.held.set('TABU ZORDER_CUST', 'DEVK900001');
    system.held.set('DEVC ZORDERS', 'DEVK900001');
    const { run, record } = await check([{ id: 'DEVK900001', origin: 'assigned' }]);
    expect(run.status).toBe('completed');
    expect(record?.outcome).toBe('passed');
    expect(record?.objects.map((entry) => entry.object)).toEqual(['CLAS ZCL_ORDER']);
    expect(record?.notChecked).toEqual([
      'TABU ZORDER_CUST (DEVK900001): ECF reads no objects of the type TABU.',
      'DEVC ZORDERS (DEVK900001): a package holds no code.',
    ]);
    // Asked of the system was the class only.
    expect(system.calls.filter((call) => call.startsWith('state '))).toEqual([
      'state CLAS ZCL_ORDER',
    ]);
  });

  it('is incomplete when a check of the system could not run, and never passed', async () => {
    held(classOf('ZCL_ORDER', '', WITH_TEST), 'DEVK900001');
    system.broken.add('atc');
    const { run, record } = await check([{ id: 'DEVK900001', origin: 'assigned' }]);
    expect(run.status).toBe('stopped');
    expect(record?.outcome).toBe('incomplete');
    expect(record?.checks.find((entry) => entry.check === 'atc')).toMatchObject({
      status: 'not-run',
      reason: 'The check is not available.',
    });
  });

  it('takes in the requests ECF knows for the feature, and says when the feature does not name one', async () => {
    held(classOf('ZCL_ORDER', '', WITH_TEST), 'DEVK900001');
    held(classOf('ZCL_ECF', '', WITH_TEST), 'DEVK900009');
    // As after a deployment of ECF for this feature: the request is noted for the feature.
    const first = await check([{ id: 'DEVK900001', origin: 'assigned' }]);
    await sql(
      `INSERT INTO ecf_WorkItemTransports (kind, workItem, system, request, source, setAt, setBy)
       VALUES ('feature', '${first.feature.id}', 'DEV', 'DEVK900009', 'ecf', now(), 'ecf')`,
    );
    port.put({
      ...first.feature,
      fields: { ...first.feature.fields, status: 'IN_TESTING' },
      changedAt: '2026-12-22T12:00:00.000000Z',
    });
    await readAllProjects(port);
    await handleTransitions(port);
    port.put({
      ...first.feature,
      fields: { ...first.feature.fields, status: 'SUCCESSFULLY_TESTED' },
      changedAt: '2026-12-22T12:30:00.000000Z',
    });
    await readAllProjects(port);
    await handleTransitions(port);
    const deadline = Date.now() + 10_000;
    let records: TransportCheckRecord[] = [];
    while (records.length < 2) {
      if (Date.now() > deadline) throw new Error('The second check did not come.');
      await new Promise((resolve) => setTimeout(resolve, 25));
      records = (
        await sql(
          `SELECT a.content FROM ecf_Artifacts a JOIN ecf_Runs r ON r.ID = a.run_ID
           WHERE r.workItem = '${first.feature.id}' AND a.kind = 'transport-check' ORDER BY a.createdAt`,
        )
      ).rows.map((row) => JSON.parse(row.content) as TransportCheckRecord);
    }
    const second = records[1];
    expect(second?.transports.map((entry) => `${entry.id} ${entry.origin}`)).toEqual([
      'DEVK900001 assigned',
      'DEVK900009 ecf',
    ]);
    expect(second?.objects.map((entry) => entry.object)).toEqual([
      'CLAS ZCL_ORDER',
      'CLAS ZCL_ECF',
    ]);
    expect(second?.findings).toEqual([
      {
        severity: 'warning',
        check: 'transport',
        object: null,
        path: null,
        line: null,
        message:
          'The transport request DEVK900009 holds what ECF brought into DEV for this feature, and the feature does not name it in Cloud ALM: it would not move on with the feature.',
      },
    ]);
    // A warning does not block unless the template says so.
    expect(second?.outcome).toBe('passed');
  });

  it('fails as a step, with the reason, when Cloud ALM or the system cannot be asked', async () => {
    held(classOf('ZCL_ORDER', '', WITH_TEST), 'DEVK900001');
    setDeploymentTarget('DEV', {
      role: 'development',
      system: {
        label: 'DEV',
        open: async () => {
          throw new Error('connect ECONNREFUSED');
        },
      },
    });
    const { run, record } = await check([{ id: 'DEVK900001', origin: 'assigned' }]);
    expect(run.status).toBe('failed');
    expect(record).toBeUndefined();
    expect(run.detail).toBe('The SAP system DEV could not be reached: connect ECONNREFUSED');
  });
});
