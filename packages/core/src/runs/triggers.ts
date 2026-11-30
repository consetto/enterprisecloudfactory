/**
 * Whether a change of a work item is the one a template waits for (requirement TPL-05).
 */
import type { FieldCondition } from '../templates/model.ts';
import { APPEARED, type Transition } from '../workitems/transitions.ts';
import type { FieldValue, WorkItemFields } from '../workitems/work-item.ts';

/** Whether a field has the value. A list, such as the tags, has it when it contains it. */
export function hasValue(value: FieldValue | undefined, expected: string): boolean {
  if (value === undefined || value === null) return false;
  if (typeof value === 'object') return value.includes(expected);
  return String(value) === expected;
}

/**
 * Whether a transition makes a condition true: the field reaches the value, coming from another
 * one. A work item that appears with the value has reached it as well.
 *
 * @param fields The fields of the work item as they are now, for a work item that just appeared.
 */
export function conditionMet(
  condition: FieldCondition,
  transition: Transition,
  fields: WorkItemFields,
): boolean {
  if (transition.field === APPEARED) return hasValue(fields[condition.field], condition.becomes);
  if (transition.field !== condition.field) return false;
  return (
    hasValue(transition.to, condition.becomes) && !hasValue(transition.from, condition.becomes)
  );
}
