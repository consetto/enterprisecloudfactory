/**
 * The check of what a feature is about to move on (requirements COD-18, D65; architecture,
 * section 7.19).
 *
 * A feature that people have tested goes on to the next system by its transport requests. This
 * step reads which requests the feature names in Cloud ALM, reads from the development system
 * what they hold, and runs the checks of the system on those objects as they are there. It
 * brings nothing into the system and takes nothing from git: it is also for code that never
 * was in git.
 *
 * What it cannot check, it says: a request the system does not have, an entry it cannot name
 * the object of, an object of a kind no check exists for. Nothing of that counts as passed.
 */

import { createHash } from 'node:crypto';
import {
  type AbapSession,
  type CheckReport,
  checkObjects,
  type ObjectState,
  objectsOfRequest,
} from '@ecf/abap-deploy';
import { SOURCE_TYPES, SUPPORTED_TYPES } from '@ecf/abapgit';
import {
  type CheckStep,
  type Finding as CommonFinding,
  canonicalJson,
  type FeatureTransport,
  type JsonValue,
  type ReviewOutcome,
  type Severity,
  type Stage,
  type Step,
  type StepExecutor,
  type StepRequest,
  type StepResult,
  SYSTEM_CHECKS,
} from '@ecf/core';
import cds from '@sap/cds';
import { deploymentTarget, workItemPort } from '../ports.ts';
import { beginFeatureCheck, endFeatureCheck } from './outdated-checks.ts';

const PROJECTS = 'ecf.Projects';
const ARTIFACTS = 'ecf.Artifacts';
const TRANSPORTS = 'ecf.WorkItemTransports';
const RUN_FEATURES = 'ecf.RunFeatures';
const RUNS = 'ecf.Runs';

/** The kind of the record this step keeps. */
export const TRANSPORT_CHECK = 'transport-check';

/** More objects than this are not checked in one step: the step says so and is incomplete. */
export const MAX_OBJECTS = 300;

const LOG = cds.log('systems');
const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');

/** A transport request of the feature, with what the system says of it. */
export interface CheckedTransport {
  readonly id: string;
  /**
   * How ECF knows of it: assigned to the feature in Cloud ALM, added to it there by hand, or
   * created or named in ECF for a requirement of the feature.
   */
  readonly origin: FeatureTransport['origin'] | 'ecf';
  /** Whether the system has a request of this number. */
  readonly found: boolean;
  readonly description: string | null;
  readonly owner: string | null;
  /** Whether it is released. Nothing for a request the system does not have. */
  readonly released: boolean | null;
}

/** The result of the step as ECF keeps it. */
export interface TransportCheckRecord {
  readonly system: string;
  readonly feature: string;
  readonly transports: readonly CheckedTransport[];
  /** The objects of the requests, each once, with the requests that hold it. */
  readonly objects: readonly {
    object: string;
    transports: readonly string[];
    /**
     * `checked`: the system has the object, and the checks of the step were asked for it.
     * `not-there`: the system has no such object, as after a deletion.
     */
    state: 'checked' | 'not-there';
    /**
     * The checks that ran on the object and gave a result. None for an object of a kind the
     * checks of the step do not cover, such as a data element with a syntax check: the system
     * has it and nothing looked at it, which `notChecked` says as well. Not there in records
     * of versions that did not tell the two apart.
     */
    checks?: readonly string[];
    /**
     * What the system held of the object when it was checked: for each part of its source the
     * SHA-256 of the active version, or under `values` that of an object written from values.
     * Kept for a later look at whether the code is still what was checked; nothing reads it
     * yet. Not there for an object the system does not have, and in older records.
     */
    version?: Readonly<Record<string, string>>;
  }[];
  /** What the requests hold and ECF did not check, each with the request and why. */
  readonly notChecked: readonly string[];
  readonly checks: readonly { check: string; object: string; status: string; reason?: string }[];
  readonly findings: readonly CommonFinding[];
  readonly outcome: ReviewOutcome;
  readonly blocking: readonly Severity[];
  readonly notes: readonly string[];
}

function failed(reason: string): StepResult {
  return { outcome: 'failed', reason };
}

/** The findings of the checks, in the common form, and whether one did not run. */
export function judgeChecks(reports: readonly CheckReport[]): {
  findings: CommonFinding[];
  notRun: boolean;
} {
  const findings: CommonFinding[] = [];
  let notRun = false;
  for (const report of reports) {
    const object = `${report.type} ${report.name}`;
    const finding = (severity: Severity, message: string, line: number | null = null) =>
      findings.push({ severity, check: report.check, object, path: null, line, message });
    for (const found of report.findings) {
      finding(
        found.severity,
        found.rule ? `${found.message} (${found.rule})` : found.message,
        found.line ?? null,
      );
    }
    if (report.status === 'not-run') notRun = true;
    if (report.status === 'failed' && report.findings.length === 0) {
      finding('error', report.reason ?? 'The check failed.');
    }
    if (report.status === 'no-tests') finding('info', 'The object has no unit tests.');
  }
  return { findings, notRun };
}

/** What the system holds of an object, in a form that two looks at it can be compared by. */
function versionOf(state: ObjectState): Record<string, string> | undefined {
  const version: Record<string, string> = {};
  for (const [part, held] of Object.entries(state.parts)) {
    if (held?.active) version[part] = held.active;
  }
  if (state.values !== null) {
    version.values = sha256(canonicalJson(state.values as unknown as JsonValue));
  }
  return Object.keys(version).length === 0 ? undefined : version;
}

/** Whether a check looked at an object: it is there, and at least one check gave a result. */
const wasChecked = (object: TransportCheckRecord['objects'][number]): boolean =>
  object.state === 'checked' && (object.checks === undefined || object.checks.length > 0);

/** One line for people: how the check went. */
export function transportCheckTitle(record: TransportCheckRecord): string {
  const outcome =
    record.outcome === 'passed'
      ? 'Passed'
      : record.outcome === 'blocked'
        ? 'Blocked'
        : 'Incomplete';
  const errors = record.findings.filter((finding) => finding.severity === 'error').length;
  const checked = record.objects.filter(wasChecked).length;
  return `${outcome}: ${checked} object(s) of ${record.transports.length} transport request(s) checked in ${record.system}${
    errors > 0 ? `, ${errors} error(s)` : ''
  }${record.notChecked.length > 0 ? `, ${record.notChecked.length} entr(ies) not checked` : ''}`;
}

export interface TransportCheckSettings {
  /** The address of ECF for people, for the link from the feature to the check. */
  readonly publicUrl?: string;
}

export class TransportCheckExecutor implements StepExecutor {
  private readonly settings: TransportCheckSettings;

  constructor(settings: TransportCheckSettings = {}) {
    this.settings = settings;
  }

  problems(step: Step, _stage: Stage): readonly string[] {
    if (step.type !== 'check') return [`Step "${step.id}" is no check step.`];
    const problems: string[] = [];
    const unknown = step.checks.filter(
      (check) => !(SYSTEM_CHECKS as readonly string[]).includes(check),
    );
    if (unknown.length > 0) {
      problems.push(
        `Step "${step.id}" names checks ECF does not run in a system: ${unknown.join(', ')}. Possible: ${SYSTEM_CHECKS.join(', ')}.`,
      );
    }
    if (step.atcVariant !== undefined && !step.checks.includes('atc')) {
      problems.push(`Step "${step.id}" names a variant of the ATC and does not run the ATC.`);
    }
    if (step.atcExcept !== undefined && !step.checks.includes('atc')) {
      problems.push(
        `Step "${step.id}" names object types the ATC is left out for and does not run the ATC.`,
      );
    }
    if (!workItemPort()) {
      problems.push(
        `Step "${step.id}" reads the transport requests of a feature from Cloud ALM, but no connection to Cloud ALM is configured for this installation.`,
      );
    } else if (step.mark !== undefined && !workItemPort()?.writer) {
      problems.push(
        `Step "${step.id}" marks the feature in Cloud ALM, but writing to Cloud ALM is switched off for this installation. Leave out "mark", or switch writing on.`,
      );
    }
    if (step.mark !== undefined && this.settings.publicUrl === undefined) {
      problems.push(
        `Step "${step.id}" marks the feature with a link to the run, but this installation does not know its own address (ecf.publicUrl).`,
      );
    }
    return problems;
  }

  /** The requests ECF created or was told for the requirements of the feature, in this system. */
  private async knownToEcf(feature: string, system: string): Promise<string[]> {
    const { SELECT } = cds.ql;
    return cds.tx(async () => {
      const runs = (await SELECT.from(RUN_FEATURES).columns('run_ID').where({ feature })) as {
        run_ID: string;
      }[];
      const items = new Map<string, { kind: string; workItem: string }>([
        [`feature ${feature}`, { kind: 'feature', workItem: feature }],
      ]);
      if (runs.length > 0) {
        const rows = (await SELECT.from(RUNS)
          .columns('kind', 'workItem')
          .where({ ID: { in: runs.map((run) => run.run_ID) } })) as {
          kind: string;
          workItem: string;
        }[];
        for (const row of rows) items.set(`${row.kind} ${row.workItem}`, row);
      }
      const requests = new Set<string>();
      for (const item of items.values()) {
        const rows = (await SELECT.from(TRANSPORTS)
          .columns('request')
          .where({ kind: item.kind, workItem: item.workItem, system })) as { request: string }[];
        for (const row of rows) requests.add(row.request.toUpperCase());
      }
      return [...requests].sort();
    });
  }

  async execute(request: StepRequest): Promise<StepResult> {
    const step = request.step as CheckStep;
    if (step.type !== 'check' || step.target !== 'transports') {
      return failed('The step is no check of the transport requests of a feature.');
    }
    const feature = request.run.workItem;
    if (feature.kind !== 'feature') {
      return failed(
        'The step checks the transport requests of a feature, and this run is for a requirement. Use it in a template that starts with a feature.',
      );
    }
    const port = workItemPort();
    if (!port) return failed('No connection to Cloud ALM is configured.');
    const { SELECT, INSERT } = cds.ql;
    const project = (await cds.tx(() =>
      SELECT.one.from(PROJECTS).columns('sapSystem').where({ ID: request.run.project }),
    )) as { sapSystem: string | null } | undefined;
    const systemName = project?.sapSystem;
    if (!systemName) {
      return failed('The project names no development system. A system admin names one.');
    }
    const target = deploymentTarget(systemName);
    if (!target) return failed(`ECF is not connected to the SAP system ${systemName}.`);
    if (target.role !== 'development') {
      return failed(
        `The SAP system ${systemName} has the role ${target.role}; the transport requests of a feature are checked in the development system.`,
      );
    }
    const blocking: readonly Severity[] = step.blocking ?? ['error'];

    // Which requests. What Cloud ALM could not be asked is no feature without requests.
    let named: readonly FeatureTransport[];
    try {
      named = await port.transportsOf(feature);
    } catch (error) {
      return failed(
        `Cloud ALM did not give the transport requests of the feature: ${(error as Error).message.replace(/\s+/g, ' ').slice(0, 300)}`,
      );
    }
    const origins = new Map<string, CheckedTransport['origin']>(
      named.map((transport) => [transport.id, transport.origin]),
    );
    const findings: CommonFinding[] = [];
    const notes: string[] = [];
    for (const known of await this.knownToEcf(feature.id, systemName)) {
      if (origins.has(known)) continue;
      origins.set(known, 'ecf');
      // What ECF deployed for the feature and the feature does not name stays behind.
      findings.push({
        severity: 'warning',
        check: 'transport',
        object: null,
        path: null,
        line: null,
        message: `The transport request ${known} holds what ECF brought into ${systemName} for this feature, and the feature does not name it in Cloud ALM: it would not move on with the feature.`,
      });
    }

    // Noted before the first read of the system: a deployment of ECF that writes into one of
    // these requests from now on makes this check outdated, also while it still runs.
    const checkId = await beginFeatureCheck({
      run: request.run.id,
      feature: feature.id,
      system: systemName,
      requests: [...origins.keys()],
    });

    let session: AbapSession;
    try {
      session = await target.system.open(request.signal);
    } catch (error) {
      return failed(
        `The SAP system ${systemName} could not be reached: ${(error as Error).message.replace(/\s+/g, ' ').slice(0, 300)}`,
      );
    }
    const transports: CheckedTransport[] = [];
    const holders = new Map<string, { type: string; name: string; transports: string[] }>();
    const notChecked: string[] = [];
    let reports: CheckReport[] = [];
    const objects: TransportCheckRecord['objects'][number][] = [];
    let cut = false;
    try {
      for (const [id, origin] of origins) {
        const held = await session.request(id);
        if (!held) {
          transports.push({
            id,
            origin,
            found: false,
            description: null,
            owner: null,
            released: null,
          });
          findings.push({
            severity: 'error',
            check: 'transport',
            object: null,
            path: null,
            line: null,
            message: `The feature names the transport request ${id}, and ${systemName} has no request of that number: what it holds cannot be checked.`,
          });
          continue;
        }
        transports.push({
          id,
          origin,
          found: true,
          description: held.description || null,
          owner: held.owner || null,
          released: !held.modifiable,
        });
        const { objects: refs, other } = objectsOfRequest(held);
        for (const entry of other) {
          notChecked.push(`${entry} (${id}): ECF cannot tell which object the entry belongs to.`);
        }
        for (const ref of refs) {
          const key = `${ref.type} ${ref.name}`;
          const holder = holders.get(key) ?? { ...ref, transports: [] };
          holder.transports.push(id);
          holders.set(key, holder);
        }
      }

      // What is there to check. A package is no code; an object the system no longer has was
      // deleted, which the request carries on.
      const there: { type: string; name: string }[] = [];
      for (const [key, holder] of holders) {
        // The session is not ended with the step, so the step looks itself between two objects.
        request.signal?.throwIfAborted();
        if (holder.type === 'DEVC') {
          notChecked.push(`${key} (${holder.transports.join(', ')}): a package holds no code.`);
          continue;
        }
        // Settings of a table, texts, and every kind of object ECF does not read: what is in
        // them is not checked, and that is said.
        if (!SUPPORTED_TYPES.includes(holder.type)) {
          notChecked.push(
            `${key} (${holder.transports.join(', ')}): ECF reads no objects of the type ${holder.type}.`,
          );
          continue;
        }
        if (there.length >= MAX_OBJECTS) {
          cut = true;
          notChecked.push(
            `${key} (${holder.transports.join(', ')}): more objects than one check takes.`,
          );
          continue;
        }
        let exists: boolean;
        let version: Record<string, string> | undefined;
        try {
          const state = await session.state(holder);
          exists = state.exists;
          if (exists) version = versionOf(state);
        } catch (error) {
          notChecked.push(
            `${key} (${holder.transports.join(', ')}): the system did not say whether it has the object (${(error as Error).message.replace(/\s+/g, ' ').slice(0, 200)}).`,
          );
          cut = true;
          continue;
        }
        objects.push({
          object: key,
          transports: holder.transports,
          state: exists ? 'checked' : 'not-there',
          ...(version === undefined ? {} : { version }),
        });
        if (exists) there.push({ type: holder.type, name: holder.name });
      }

      reports = await checkObjects(
        session,
        there,
        {
          syntax: step.checks.includes('syntax'),
          unitTests: step.checks.includes('abap-unit'),
          atc: step.checks.includes('atc')
            ? {
                ...(step.atcVariant === undefined ? {} : { variant: step.atcVariant }),
                ...(step.atcExcept === undefined ? {} : { except: step.atcExcept }),
              }
            : false,
        },
        (ref) => SOURCE_TYPES.includes(ref.type),
        request.signal,
      );
    } finally {
      await session.close().catch(() => undefined);
    }

    // Which checks gave a result for which object. An object none of them looked at is in the
    // system and in the request, and is no object that was checked: a table with a syntax
    // check, a class without tests where only the tests are asked for.
    const ran = new Map<string, string[]>();
    for (const report of reports) {
      if (report.status !== 'passed' && report.status !== 'failed' && report.status !== 'not-run') {
        continue;
      }
      const key = `${report.type} ${report.name}`;
      ran.set(key, [...(ran.get(key) ?? []), report.check]);
    }
    for (const object of objects) {
      if (object.state !== 'checked') continue;
      object.checks = ran.get(object.object) ?? [];
      if (object.checks.length > 0) continue;
      const asked = reports.some((report) => `${report.type} ${report.name}` === object.object);
      notChecked.push(
        `${object.object} (${object.transports.join(', ')}): ${
          asked
            ? 'no check of this step gave a result for it'
            : `the checks of this step have none for objects of the type ${object.object.split(' ')[0]}`
        }.`,
      );
    }

    const judged = judgeChecks(reports);
    findings.push(...judged.findings);
    const checkedObjects = objects.filter(wasChecked).length;
    if (origins.size === 0) {
      notes.push(
        'The feature names no transport request in Cloud ALM, and ECF knows of none for it: there was nothing to check.',
      );
    } else if (checkedObjects === 0) {
      notes.push('The transport requests of the feature hold no object ECF could check.');
    }
    for (const object of objects.filter((entry) => entry.state === 'not-there')) {
      notes.push(
        `${object.object} is in ${object.transports.join(', ')} and not in ${systemName}: it was deleted, and the request carries the deletion on.`,
      );
    }
    let outcome: ReviewOutcome = 'passed';
    if (findings.some((finding) => blocking.includes(finding.severity))) outcome = 'blocked';
    // Nothing checked, a check that did not run, or objects left out: that is no pass.
    else if (judged.notRun || cut || checkedObjects === 0) outcome = 'incomplete';

    const record: TransportCheckRecord = {
      system: systemName,
      feature: feature.id,
      transports,
      objects,
      notChecked,
      checks: reports.map((report) => ({
        check: report.check,
        object: `${report.type} ${report.name}`,
        status: report.status,
        ...(report.reason === undefined ? {} : { reason: report.reason }),
      })),
      findings,
      outcome,
      blocking,
      notes,
    };
    const content = canonicalJson(record as unknown as JsonValue);
    const kept = cds.utils.uuid();
    const keptAt = new Date().toISOString();
    await cds.tx(() =>
      INSERT.into(ARTIFACTS).entries({
        ID: kept,
        run_ID: request.run.id,
        stage: request.stage,
        round: request.round,
        step: step.id,
        kind: TRANSPORT_CHECK,
        content,
        hash: sha256(content),
        aiGenerated: false,
        createdAt: keptAt,
      }),
    );
    await endFeatureCheck(checkId, kept, keptAt);
    LOG.info('transport check made', {
      run: request.run.id,
      system: systemName,
      transports: transports.length,
      outcome,
    });
    return { outcome: 'succeeded', checks: outcome, summary: `${transportCheckTitle(record)}.` };
  }
}
