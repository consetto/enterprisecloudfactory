import { describe, expect, it } from 'vitest';
import {
  APPEARED,
  attributeTransitions,
  compareTimestamps,
  detectTransitions,
  isTimestamp,
  laterTimestamp,
  sameValue,
  stateHash,
  TAG_ADDED,
  timestampBefore,
  type WorkItemFields,
} from '../src/index.ts';

describe('change times of Cloud ALM', () => {
  it('compares times with different numbers of fraction digits', () => {
    // A feature has seconds, a task nanoseconds; text comparison would get these wrong.
    expect(compareTimestamps('2026-11-29T19:58:56Z', '2026-11-29T19:58:56.000000000Z')).toBe(0);
    expect(compareTimestamps('2026-11-29T19:58:56.9Z', '2026-11-29T19:58:56.10Z')).toBeGreaterThan(
      0,
    );
    expect(
      compareTimestamps('2026-11-29T19:58:56Z', '2026-11-29T19:58:56.000000001Z'),
    ).toBeLessThan(0);
  });

  it('keeps the nanoseconds a Date would drop', () => {
    const earlier = '2026-10-28T20:56:39.963333100Z';
    const later = '2026-10-28T20:56:39.963333200Z';
    expect(Date.parse(earlier)).toBe(Date.parse(later));
    expect(compareTimestamps(earlier, later)).toBeLessThan(0);
    expect(laterTimestamp(earlier, later)).toBe(later);
    expect(laterTimestamp(later, earlier)).toBe(later);
  });

  it('treats an absent time as the earliest', () => {
    expect(laterTimestamp(undefined, '2026-11-29T19:58:56Z')).toBe('2026-11-29T19:58:56Z');
    expect(laterTimestamp('2026-11-29T19:58:56Z', undefined)).toBe('2026-11-29T19:58:56Z');
    expect(laterTimestamp(undefined, undefined)).toBeUndefined();
  });

  it('gives a bound before a time, for a read that overlaps the last one', () => {
    expect(timestampBefore('2026-10-28T20:56:39.963333100Z', 120_000)).toBe(
      '2026-10-28T20:54:39.963Z',
    );
    expect(timestampBefore('2026-11-29T00:00:10Z', 30_000)).toBe('2026-11-28T23:59:40.000Z');
  });

  it('refuses what is not a time in UTC', () => {
    for (const value of [
      '',
      'yesterday',
      '2026-11-29',
      '2026-11-29T19:58:56+01:00',
      '2026-13-45T00:00:00Z',
      // A day its month does not have, which the platform would read as a day of the next.
      '2026-02-30T00:00:00Z',
      '2026-04-31T12:00:00.5Z',
      '2026-11-29T24:00:00Z',
    ]) {
      expect(isTimestamp(value), value).toBe(false);
      expect(() => compareTimestamps(value, '2026-11-29T19:58:56Z'), value).toThrow(TypeError);
    }
    expect(isTimestamp(undefined)).toBe(false);
    expect(isTimestamp('2026-11-29T19:58:56.123456789Z')).toBe(true);
    expect(isTimestamp('2028-02-29T23:59:59Z')).toBe(true);
  });
});

const requirement: WorkItemFields = {
  title: 'Print the delivery note in two languages',
  status: 'CIPREQUOPEN',
  subStatus: 'CREATED',
  approvalState: null,
  assignee: null,
  tags: ['ECF', 'Wave 1'],
  customField1: null,
};

describe('state of a work item', () => {
  it('has the same fingerprint whatever the order of fields and tags', () => {
    const a = { type: 'CALMREQU', displayId: '3-11', fields: requirement };
    const b = {
      type: 'CALMREQU',
      displayId: '3-11',
      fields: {
        ...Object.fromEntries(Object.entries(requirement).reverse()),
        tags: ['Wave 1', 'ECF'],
      },
    };
    expect(stateHash(a)).toBe(stateHash(b));
    expect(stateHash(a)).toMatch(/^[0-9a-f]{64}$/);
  });

  it('has another fingerprint when a watched value differs', () => {
    const base = { type: 'CALMREQU', displayId: '3-11', fields: requirement };
    expect(stateHash({ ...base, fields: { ...requirement, tags: ['ECF'] } })).not.toBe(
      stateHash(base),
    );
    expect(stateHash({ ...base, fields: { ...requirement, status: 'CIPREQUINP' } })).not.toBe(
      stateHash(base),
    );
    expect(stateHash({ ...base, type: 'CALMUS' })).not.toBe(stateHash(base));
  });

  it('makes no difference between a field without a value and no field', () => {
    const base = { type: 'CALMREQU', displayId: '3-11', fields: requirement };
    const { approvalState: _none, ...without } = requirement;
    expect(stateHash({ ...base, fields: without })).toBe(stateHash(base));
    expect(detectTransitions(requirement, without, 'CALMREQU')).toEqual([]);
  });

  it('compares lists as sets', () => {
    expect(sameValue(['a', 'b'], ['b', 'a'])).toBe(true);
    expect(sameValue(['a', 'a', 'b'], ['a', 'b'])).toBe(true);
    expect(sameValue(['a'], ['a', 'b'])).toBe(false);
    expect(sameValue(null, undefined)).toBe(true);
    expect(sameValue('1', 1)).toBe(false);
  });
});

describe('transitions', () => {
  it('reports a new work item once, not field by field', () => {
    expect(detectTransitions(undefined, requirement, 'CALMREQU')).toEqual([
      { field: APPEARED, from: null, to: 'CALMREQU' },
    ]);
  });

  it('reports nothing for the same state', () => {
    const reordered = { ...requirement, tags: ['Wave 1', 'ECF'] };
    expect(detectTransitions(requirement, reordered, 'CALMREQU')).toEqual([]);
  });

  it('reports each watched field that changed, with both values', () => {
    const now = {
      ...requirement,
      status: 'CIPREQUINP',
      approvalState: 'READY_4_APPR',
      tags: ['ECF', 'ECF: In review'],
      customField1: 'ecf-stage:review',
    };
    expect(detectTransitions(requirement, now, 'CALMREQU')).toEqual([
      { field: 'approvalState', from: null, to: 'READY_4_APPR' },
      { field: 'customField1', from: null, to: 'ecf-stage:review' },
      { field: 'status', from: 'CIPREQUOPEN', to: 'CIPREQUINP' },
      { field: 'tags', from: ['ECF', 'Wave 1'], to: ['ECF', 'ECF: In review'] },
    ]);
  });

  it('reports a field that came or went', () => {
    const { subStatus: _gone, ...without } = requirement;
    expect(detectTransitions(requirement, { ...without, priority: 30 }, 'CALMREQU')).toEqual([
      { field: 'priority', from: null, to: 30 },
      { field: 'subStatus', from: 'CREATED', to: null },
    ]);
  });
});

describe('own writes', () => {
  const transitions = [
    { field: 'status', from: 'CIPREQUOPEN', to: 'CIPREQUINP' },
    { field: 'tags', from: ['ECF'], to: ['ECF', 'ECF: In review'] },
  ];

  it('attributes a transition to ECF when it reads back what ECF wrote', () => {
    const attributed = attributeTransitions(transitions, [
      { id: 'w1', field: 'tags', value: ['ECF: In review', 'ECF'] },
    ]);
    expect(attributed).toEqual([
      { ...transitions[0], origin: 'external' },
      { ...transitions[1], origin: 'ecf', expectedWriteId: 'w1' },
    ]);
  });

  it('takes a work item ECF created for its own when it appears, whatever its type', () => {
    const appeared = [{ field: APPEARED, from: null, to: 'CALMFEAT' }];
    expect(attributeTransitions(appeared, [{ id: 'w1', field: APPEARED, value: null }])).toEqual([
      { ...appeared[0], origin: 'ecf', expectedWriteId: 'w1' },
    ]);
    // An expectation of a value of another field says nothing of it.
    expect(
      attributeTransitions(appeared, [{ id: 'w1', field: 'status', value: null }])[0]?.origin,
    ).toBe('external');
  });

  it('takes a tag ECF added for its own, whatever the other tags are by then', () => {
    const write = [{ id: 'w1', field: TAG_ADDED, value: 'ECF' }];
    const origin = (from: string[] | null, to: string[]) =>
      attributeTransitions([{ field: 'tags', from, to }], write)[0]?.origin;
    expect(origin(['Wave 1'], ['Wave 1', 'ECF'])).toBe('ecf');
    expect(origin(null, ['ecf'])).toBe('ecf');
    // A person changed the tags as well: that is theirs, and may start something.
    expect(origin(['Wave 1'], ['Wave 2', 'ECF'])).toBe('external');
    expect(origin(['Wave 1'], ['Wave 1', 'ECF', 'Urgent'])).toBe('external');
    expect(origin(['Wave 1'], ['Wave 1', 'Urgent'])).toBe('external');
    // It explains tags only, and one change of them.
    expect(
      attributeTransitions(
        [
          { field: 'customField1', from: null, to: 'ECF' },
          { field: 'tags', from: [], to: ['ECF'] },
          { field: 'tags', from: [], to: ['ECF'] },
        ],
        write,
      ).map((transition) => transition.origin),
    ).toEqual(['external', 'ecf', 'external']);
  });

  it('attributes a transition to someone else when the value is not the one ECF wrote', () => {
    // ECF set the status to "in progress"; a person then set it to "blocked".
    const attributed = attributeTransitions(
      [{ field: 'status', from: 'CIPREQUOPEN', to: 'CIPREQUBLOCKED' }],
      [{ id: 'w1', field: 'status', value: 'CIPREQUINP' }],
    );
    expect(attributed).toEqual([
      { field: 'status', from: 'CIPREQUOPEN', to: 'CIPREQUBLOCKED', origin: 'external' },
    ]);
  });

  it('lets one write explain one transition only', () => {
    const twice = [
      { field: 'customField1', from: null, to: 'review' },
      { field: 'customField1', from: 'design', to: 'review' },
    ];
    const attributed = attributeTransitions(twice, [
      { id: 'w1', field: 'customField1', value: 'review' },
    ]);
    expect(attributed.map((transition) => transition.origin)).toEqual(['ecf', 'external']);
  });

  it('attributes everything to others when ECF wrote nothing', () => {
    expect(attributeTransitions(transitions, []).map((t) => t.origin)).toEqual([
      'external',
      'external',
    ]);
  });
});
