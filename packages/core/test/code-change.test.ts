import { describe, expect, it } from 'vitest';
import { CODE_CHANGE_SCHEMA, readCodeChange } from '../src/index.ts';

const answer = (change: Record<string, unknown> = {}) => ({
  summary: 'Added the method NET to ZCL_TAX.',
  changedObjects: [{ type: 'CLAS', name: 'ZCL_TAX', change: 'changed' }],
  checks: { ran: true, clean: true, remaining: [] },
  notDone: [],
  assumptions: ['The rate is a whole number.'],
  ...change,
});

describe('the account an agent gives of its change', () => {
  it('is read when it has the form', () => {
    const read = readCodeChange(answer());
    expect('change' in read && read.change.changedObjects[0]?.name).toBe('ZCL_TAX');
  });

  it('is refused with the place of what is wrong', () => {
    const faults: [Record<string, unknown>, RegExp][] = [
      [{ summary: '' }, /summary is empty/],
      [{ changedObjects: 'none' }, /changedObjects is not a list/],
      [{ changedObjects: [{ type: 'CLAS', name: 'Z', change: 'renamed' }] }, /change is none of/],
      [{ changedObjects: [{ type: 'CLAS', name: 'Z' }] }, /lacks "change"/],
      [{ checks: { ran: 'yes', clean: true, remaining: [] } }, /checks.ran is not yes or no/],
      [{ checks: { ran: true, clean: true } }, /checks lacks "remaining"/],
      [{ notDone: [''] }, /notDone\[0\] is empty/],
      [{ assumptions: undefined }, /assumptions is not a list/],
      [{ extra: 1 }, /unknown part "extra"/],
    ];
    for (const [change, expected] of faults) {
      const read = readCodeChange(answer(change));
      expect('fault' in read ? read.fault : 'accepted', JSON.stringify(change)).toMatch(expected);
    }
    expect(readCodeChange(null)).toEqual({ fault: 'The answer is not an object.' });
  });

  it('cuts a text that is too long: a change that was paid for is not lost for its account', () => {
    const read = readCodeChange(
      answer({
        summary: 'x'.repeat(4001),
        changedObjects: [{ type: 'Customizing activity '.repeat(8), name: 'Z', change: 'changed' }],
      }),
    );
    if (!('change' in read)) throw new Error(read.fault);
    expect(read.change.summary).toHaveLength(4000);
    expect(read.change.changedObjects[0]?.type).toHaveLength(80);
    expect(read.change.changedObjects[0]?.type.endsWith('…')).toBe(true);
    expect(read.cut).toHaveLength(2);
  });

  it('has a schema that names every part the reader asks for', () => {
    expect(CODE_CHANGE_SCHEMA.required).toEqual([
      'summary',
      'changedObjects',
      'checks',
      'notDone',
      'assumptions',
    ]);
  });
});
