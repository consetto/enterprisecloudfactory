/**
 * What ECF wrote to a work item and expects to read back (requirement CALM-08).
 *
 * A module that writes a watched field calls `expectWrite` in the transaction in which it decides
 * to write, before the request leaves. When the reader later finds that field with that value, the
 * transition is ECF's own and starts nothing.
 */
import { canonicalJson, type FieldValue, type WorkItemRef } from '@ecf/core';
import cds from '@sap/cds';

/**
 * How long a write may take to show up in a read. Long enough for a slow interface and a read
 * that failed a few times; short enough that a later change by a person to the same value is
 * taken for what it is.
 */
export const DEFAULT_EXPECTATION_MS = 15 * 60_000;

export async function expectWrite(
  workItem: WorkItemRef,
  field: string,
  value: FieldValue,
  options: { validForMs?: number } = {},
): Promise<string> {
  const id = cds.utils.uuid();
  const now = Date.now();
  await cds.ql.INSERT.into('ecf.ExpectedWrites').entries({
    ID: id,
    kind: workItem.kind,
    workItem: workItem.id,
    field,
    value: canonicalJson(value),
    writtenAt: new Date(now).toISOString(),
    expiresAt: new Date(now + (options.validForMs ?? DEFAULT_EXPECTATION_MS)).toISOString(),
  });
  return id;
}
