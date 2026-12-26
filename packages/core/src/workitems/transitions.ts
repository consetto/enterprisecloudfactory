/**
 * What changed on a work item between two reads (requirement CALM-03), and who changed it
 * (CALM-08).
 */
import { type FieldValue, normaliseFields, sameValue, type WorkItemFields } from './work-item.ts';

/** The pseudo field of the transition that says: this work item was not there before. */
export const APPEARED = '$appeared';

/**
 * The field of an expectation that says: ECF added this tag, whatever tags the work item had.
 * It explains a change of `tags` that added exactly this tag and took none away.
 *
 * Adding a tag moves no change time in Cloud ALM, so the tag is read back when the work item
 * changes next, which may be days later and with other tags than at the time of the write: an
 * expectation of the whole list would not match then.
 */
export const TAG_ADDED = 'tags:added';

/** One watched field that has another value than at the last read. */
export interface Transition {
  /** ECF's name of the field, or `APPEARED`. */
  readonly field: string;
  /** The value at the last read; `null` when the field had none or the item is new. */
  readonly from: FieldValue;
  readonly to: FieldValue;
}

/**
 * Compares the watched fields of two reads of one work item.
 *
 * A work item seen for the first time yields one transition, `APPEARED`, and none per field: what
 * a new item means is decided on its whole state, not field by field. The same state yields
 * nothing.
 *
 * @param previous The fields stored at the last read, or nothing for a new work item.
 * @param current The fields just read.
 * @param type The type of the work item, which becomes the value of `APPEARED`.
 */
export function detectTransitions(
  previous: WorkItemFields | undefined,
  current: WorkItemFields,
  type: string,
): Transition[] {
  if (previous === undefined) return [{ field: APPEARED, from: null, to: type }];
  const before = normaliseFields(previous);
  const after = normaliseFields(current);
  const fields = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort();
  return fields
    .filter((field) => !sameValue(before[field], after[field]))
    .map((field) => ({ field, from: before[field] ?? null, to: after[field] ?? null }));
}

/** The one tag a change of tags added, in lower case, when it added one and took none away. */
function onlyTagAdded(from: FieldValue, to: FieldValue): string | undefined {
  if (!Array.isArray(to)) return undefined;
  const before = new Set((Array.isArray(from) ? from : []).map((tag) => tag.toLowerCase()));
  const after = new Set(to.map((tag) => tag.toLowerCase()));
  if ([...before].some((tag) => !after.has(tag))) return undefined;
  const added = [...after].filter((tag) => !before.has(tag));
  return added.length === 1 ? added[0] : undefined;
}

/** Who a transition is attributed to. */
export type TransitionOrigin = 'external' | 'ecf';

/** A value ECF wrote to a field and expects to read back. */
export interface ExpectedWrite {
  /** Identifies the expectation for the caller, so that it can mark it as met. */
  readonly id: string;
  readonly field: string;
  readonly value: FieldValue;
}

export interface AttributedTransition extends Transition {
  readonly origin: TransitionOrigin;
  /** The expectation this transition met, when its origin is ECF. */
  readonly expectedWriteId?: string;
}

/**
 * Tells ECF's own changes from those of others.
 *
 * Cloud ALM records only the technical user for a change made through its interface, so the
 * reader cannot ask who changed a field. Instead ECF notes what it writes, and a transition to
 * exactly that value of that field is its own. Each expectation is met at most once; a transition
 * to another value is someone else's, also when ECF wrote the field shortly before.
 *
 * Two expectations say less than a value: that a work item appears, which ECF created, with
 * whatever type the system gives it (`APPEARED` without a value); and that a tag was added
 * (`TAG_ADDED`).
 *
 * @param expected Open expectations for this work item, oldest first.
 */
export function attributeTransitions(
  transitions: readonly Transition[],
  expected: readonly ExpectedWrite[],
): AttributedTransition[] {
  const open = [...expected];
  const explains = (write: ExpectedWrite, transition: Transition): boolean => {
    if (write.field === TAG_ADDED) {
      return (
        transition.field === 'tags' &&
        typeof write.value === 'string' &&
        onlyTagAdded(transition.from, transition.to) === write.value.toLowerCase()
      );
    }
    if (write.field !== transition.field) return false;
    if (transition.field === APPEARED && write.value === null) return true;
    return sameValue(write.value, transition.to);
  };
  return transitions.map((transition) => {
    const index = open.findIndex((write) => explains(write, transition));
    if (index < 0) return { ...transition, origin: 'external' as const };
    const [met] = open.splice(index, 1) as [ExpectedWrite];
    return { ...transition, origin: 'ecf' as const, expectedWriteId: met.id };
  });
}
