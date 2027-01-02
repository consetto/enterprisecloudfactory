/**
 * What happens to a run when its work item changes under it (requirements RUN-05, RUN-14,
 * CALM-04; architecture, section 7.2).
 *
 * Two things are looked at after every reading of Cloud ALM:
 *   - whether the work item is still there for the run: one that was deleted, withdrawn or moved
 *     to another project ends its runs. What ECF stored only names the candidates. Cloud ALM is
 *     asked about each of them before a run ends, and a project that Cloud ALM no longer shows
 *     to ECF ends none: that is a matter of authorisations, not of the work item;
 *   - whether the text a stage worked from is still the one of the work item, for templates that
 *     say which fields outdate which stage (`changes`). The text is not kept with the run, only
 *     a fingerprint of each field.
 *
 * ECF writes no title and no description of a requirement, so a change of them is a person's.
 */
import { createHash } from 'node:crypto';
import {
  type FieldValue,
  normaliseFields,
  type Template,
  type WorkItemDetail,
  type WorkItemFields,
  type WorkItemKind,
  type WorkItemPort,
} from '@ecf/core';
import cds from '@sap/cds';
import { templateOfRevision } from '../templates/templates.ts';
import { applyToLockedRun, ENGINE, lockRun } from './store.ts';

const RUNS = 'ecf.Runs';
const STATES = 'ecf.WorkItemStates';

const LOG = cds.log('runs');

interface ActiveRun {
  ID: string;
  project_ID: string;
  kind: WorkItemKind;
  workItem: string;
  revision_ID: string;
  basis: string | null;
}

interface StoredItem {
  kind: WorkItemKind;
  ID: string;
  project_ID: string;
  changedAt: string;
  fields: string;
  goneAt: string | null;
}

/** What a stage worked from: a fingerprint of each watched field, as of a change time. */
interface Basis {
  readonly changedAt: string;
  readonly fields: Readonly<Record<string, string>>;
}

export interface ItemChanges {
  /** Runs that ended because their work item is no longer there for them. */
  ended: number;
  /** Runs whose work item changed in a field that outdates a stage. */
  outdated: number;
  failed: number;
}

/** Why a run has no work item any more, or nothing when it has. Asks the system of record. */
async function goneNow(port: WorkItemPort, run: ActiveRun): Promise<string | undefined> {
  // Without the project nothing can be told about its work items.
  if (!(await port.findProject(run.project_ID))) {
    LOG.warn('Cloud ALM does not show the project of a run: the run is left as it is', {
      run: run.ID,
      project: run.project_ID,
    });
    return undefined;
  }
  const detail = await port.readDetail({ kind: run.kind, id: run.workItem });
  if (!detail) return 'The work item was deleted in Cloud ALM, or ECF may no longer read it.';
  if (detail.item.projectId !== run.project_ID) {
    return 'The work item was moved to another project in Cloud ALM.';
  }
  const withdrawn = port.withdrawn?.(run.kind, detail.item.fields);
  return withdrawn === undefined
    ? undefined
    : `The work item was withdrawn in Cloud ALM: ${withdrawn}.`;
}

const printOf = (value: FieldValue) =>
  createHash('sha256')
    .update(JSON.stringify(value ?? null))
    .digest('hex')
    .slice(0, 32);

function basisOf(template: Template, detail: WorkItemDetail): Basis {
  const fields = normaliseFields(detail.item.fields);
  const names = new Set((template.changes ?? []).flatMap((change) => change.fields));
  return {
    changedAt: detail.item.changedAt,
    fields: Object.fromEntries(
      [...names].sort().map((name) => {
        // Spaces and line breaks are no change of what a text says.
        const text = (value: string) => value.replace(/\s+/g, ' ').trim();
        if (name === 'description') return [name, printOf(text(detail.description))];
        if (name === 'title') return [name, printOf(text(detail.title))];
        return [name, printOf(fields[name] ?? null)];
      }),
    ),
  };
}

/** Compares the work item of a run with what the run worked from, and tells the run. */
async function compareText(
  port: WorkItemPort,
  run: ActiveRun,
  template: Template,
): Promise<boolean> {
  const detail = await port.readDetail({ kind: run.kind, id: run.workItem });
  if (!detail) return false;
  const now = basisOf(template, detail);
  return cds.tx(async () => {
    const locked = (await lockRun(run.ID)) as
      | (Awaited<ReturnType<typeof lockRun>> & { basis: string | null })
      | undefined;
    // Another instance looked at the run in the meantime, or it ended.
    if (!locked || locked.activeKey === null || locked.basis !== run.basis) return false;
    await cds.ql.UPDATE.entity(RUNS)
      .set({ basis: JSON.stringify(now) })
      .where({ ID: run.ID });
    if (run.basis === null) return false;
    const before = (JSON.parse(run.basis) as Basis).fields;
    for (const change of template.changes ?? []) {
      const fields = change.fields.filter((name) => before[name] !== now.fields[name]);
      if (fields.length === 0) continue;
      // The first entry that fits decides, as the template lists them.
      const applied = await applyToLockedRun(locked, template, {
        event: {
          type: 'item-changed',
          stage: change.outdates,
          fields: fields.join(', '),
          next: change.next,
        },
        actor: ENGINE,
      });
      return applied.ignored === undefined;
    }
    return false;
  });
}

/** Looks at every active run whose work item changed, and never throws for one of them. */
export async function followWorkItems(port: WorkItemPort): Promise<ItemChanges> {
  const { SELECT } = cds.ql;
  const result: ItemChanges = { ended: 0, outdated: 0, failed: 0 };
  const runs = (await cds.tx(() =>
    SELECT.from(RUNS)
      .columns('ID', 'project_ID', 'kind', 'workItem', 'revision_ID', 'basis')
      .where({ activeKey: { '!=': null } })
      .orderBy('startedAt'),
  )) as ActiveRun[];
  if (runs.length === 0) return result;
  const items = (await cds.tx(() =>
    SELECT.from(STATES)
      .columns('kind', 'ID', 'project_ID', 'changedAt', 'fields', 'goneAt')
      .where({ ID: { in: [...new Set(runs.map((run) => run.workItem))] } }),
  )) as StoredItem[];
  const stored = new Map(items.map((item) => [`${item.kind}:${item.ID}`, item]));

  for (const run of runs) {
    const item = stored.get(`${run.kind}:${run.workItem}`);
    if (!item) continue;
    try {
      const suspect =
        item.goneAt !== null ||
        item.project_ID !== run.project_ID ||
        port.withdrawn?.(run.kind, JSON.parse(item.fields) as WorkItemFields) !== undefined;
      if (suspect) {
        const why = await goneNow(port, run);
        if (why !== undefined) {
          const template = await templateOfRevision(run.revision_ID);
          const ended = await cds.tx(async () => {
            const locked = await lockRun(run.ID);
            if (!locked || locked.activeKey === null) return false;
            await applyToLockedRun(locked, template, {
              event: { type: 'item-gone', why },
              actor: ENGINE,
            });
            return true;
          });
          if (ended) result.ended += 1;
        }
        continue;
      }
      const seen = run.basis === null ? undefined : (JSON.parse(run.basis) as Basis).changedAt;
      if (seen === item.changedAt) continue;
      const template = await templateOfRevision(run.revision_ID);
      if (!template.changes?.length) continue;
      if (await compareText(port, run, template)) result.outdated += 1;
    } catch (error) {
      result.failed += 1;
      LOG.warn('what changed in the work item of a run could not be looked at', {
        run: run.ID,
        reason: (error as Error).message.slice(0, 300),
      });
    }
  }
  return result;
}
