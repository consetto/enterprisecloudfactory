/**
 * What ECF wrote to a work item and expects to read back (requirement CALM-08).
 *
 * A module that writes a watched field calls `expectWrite` in the transaction in which it decides
 * to write, before the request leaves. When the reader later finds that field with that value, the
 * transition is ECF's own and starts nothing.
 */
import { APPEARED, canonicalJson, type FieldValue, TAG_ADDED, type WorkItemRef } from '@ecf/core';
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

/**
 * How long a tag ECF added may take to show up in a read. Adding a tag moves no change time in
 * Cloud ALM: the reader sees the tag when the work item changes next, which may be weeks later.
 */
export const TAG_EXPECTATION_MS = 30 * 24 * 60 * 60_000;

/**
 * Notes that ECF adds a tag to a work item, whatever tags it has when the reader sees it: a
 * change of the tags that adds this one and takes none away is ECF's own.
 */
export function expectTagAdded(workItem: WorkItemRef, tag: string): Promise<string> {
  return expectWrite(workItem, TAG_ADDED, tag, { validForMs: TAG_EXPECTATION_MS });
}

/** Notes that ECF created a work item: that it appears is ECF's own change. */
export function expectAppearance(workItem: WorkItemRef): Promise<string> {
  return expectWrite(workItem, APPEARED, null);
}

/**
 * Takes an expectation back that will not be met: the write was refused, or was not needed.
 * Left open, it would explain the same change made by a person a little later.
 */
export async function withdrawExpectation(id: string): Promise<void> {
  await cds.ql.UPDATE.entity('ecf.ExpectedWrites')
    .set({ expiresAt: new Date().toISOString() })
    .where({ ID: id, metAt: null });
}
