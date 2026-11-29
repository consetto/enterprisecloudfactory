/**
 * What changed on a work item between two reads (requirement CALM-03), and who changed it
 * (CALM-08).
 */
import { type FieldValue, normaliseFields, sameValue, type WorkItemFields } from './work-item.ts';

/** The pseudo field of the transition that says: this work item was not there before. */
export const APPEARED = '$appeared';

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
 * @param expected Open expectations for this work item, oldest first.
 */
export function attributeTransitions(
  transitions: readonly Transition[],
  expected: readonly ExpectedWrite[],
): AttributedTransition[] {
  const open = [...expected];
  return transitions.map((transition) => {
    const index = open.findIndex(
      (write) => write.field === transition.field && sameValue(write.value, transition.to),
    );
    if (index < 0) return { ...transition, origin: 'external' as const };
    const [met] = open.splice(index, 1) as [ExpectedWrite];
    return { ...transition, origin: 'ecf' as const, expectedWriteId: met.id };
  });
}
