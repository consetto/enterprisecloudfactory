import cds from '@sap/cds';
import { describe, expect, it } from 'vitest';

/** The data model compiles, and the audit table has the columns the audit module writes. */
describe('data model', () => {
  it('defines the audit record with a chain', async () => {
    const model = await cds.load('db');
    const audit = model.definitions?.['ecf.AuditEvents'];
    expect(audit?.kind).toBe('entity');
    const elements = (audit as { elements: Record<string, { key?: boolean; notNull?: boolean }> })
      .elements;
    expect(Object.keys(elements).sort()).toEqual(
      [
        'action',
        'actorId',
        'actorKind',
        'details',
        'hash',
        'previousHash',
        'sequence',
        'subjectId',
        'subjectType',
        'time',
      ].sort(),
    );
    expect(elements.sequence?.key).toBe(true);
    for (const [name, element] of Object.entries(elements)) {
      if (name !== 'sequence') expect(element.notNull, `${name} is mandatory`).toBe(true);
    }
  });
});
