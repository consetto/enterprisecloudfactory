/**
 * Work items as Enterprise Cloud Factory sees them: requirements, user stories, defects, tasks and
 * features of SAP Cloud ALM, reduced to what ECF watches (requirements CALM-03, CALM-05).
 *
 * The names here are ECF's. An adapter translates the names of a work item system into them, so
 * that the rest of ECF does not depend on how Cloud ALM calls a field.
 */
import { createHash } from 'node:crypto';
import { canonicalJson } from '../audit/chain.ts';

/** The two families of work items Cloud ALM has: tasks of all types, and features. */
export type WorkItemKind = 'task' | 'feature';

export const WORK_ITEM_KINDS: readonly WorkItemKind[] = ['task', 'feature'];

export interface WorkItemRef {
  readonly kind: WorkItemKind;
  /** The key of the work item in the work item system. */
  readonly id: string;
}

/** The value of a watched field. A list is a set: its order carries no meaning. */
export type FieldValue = string | number | boolean | null | readonly string[];

/** The watched fields of a work item, by ECF's name for them. */
export type WorkItemFields = { readonly [field: string]: FieldValue };

/** A work item as read at one moment. */
export interface WorkItem extends WorkItemRef {
  readonly projectId: string;
  /** The type within its kind, for example a requirement or a defect, as the system names it. */
  readonly type: string;
  /** The id people use, for example `3-11`. */
  readonly displayId: string;
  /** When the work item system says it last changed, as that system wrote it. */
  readonly changedAt: string;
  readonly fields: WorkItemFields;
}

function normalise(value: FieldValue): FieldValue {
  return Array.isArray(value) ? [...new Set(value as readonly string[])].sort() : value;
}

/**
 * The fields in the one form in which they are stored, hashed and compared. A field without a
 * value is left out: for ECF, "empty" and "not there" are the same state.
 */
export function normaliseFields(fields: WorkItemFields): WorkItemFields {
  return Object.fromEntries(
    Object.entries(fields)
      .filter(([, value]) => value !== undefined && value !== null)
      .map(([field, value]) => [field, normalise(value)]),
  );
}

/**
 * A fingerprint of everything ECF watches on a work item. Two reads with the same fingerprint are
 * the same state, so reading a state twice has the result of reading it once (CALM-04).
 */
export function stateHash(item: Pick<WorkItem, 'type' | 'displayId' | 'fields'>): string {
  return createHash('sha256')
    .update(
      canonicalJson({
        type: item.type,
        displayId: item.displayId,
        fields: normaliseFields(item.fields),
      }),
      'utf8',
    )
    .digest('hex');
}

/** Whether two values of a field are the same, with lists compared as sets. */
export function sameValue(a: FieldValue | undefined, b: FieldValue | undefined): boolean {
  return canonicalJson(normalise(a ?? null)) === canonicalJson(normalise(b ?? null));
}
