import { describe, expect, it } from 'vitest';
import { groupFiles, repository } from '../../packages/abap-deploy/test/files.ts';
import { compareWithSystem, containsChangesOf } from '../../srv/systems/comparison.ts';

const base = [
  'METHOD total.',
  '  LOOP AT items INTO item.',
  '    sum = sum + item.',
  '  ENDLOOP.',
  'ENDMETHOD.',
].join('\n');
const hotfix = [
  'METHOD total.',
  '  " hotfix 4711',
  '  LOOP AT items INTO item.',
  '    sum = sum + round( item ).',
  '  ENDLOOP.',
  'ENDMETHOD.',
].join('\n');

describe('whether a change contains what was done in the system (TEC-06)', () => {
  it('does when it has every line the system added and none the system removed', () => {
    const combined = [
      'METHOD total.',
      '  CHECK items IS NOT INITIAL.',
      '    " hotfix 4711',
      '  LOOP AT items INTO item.',
      '    sum = sum + round( item ).',
      '  ENDLOOP.',
      'ENDMETHOD.',
    ].join('\n');
    expect(containsChangesOf(base, hotfix, combined)).toBe(true);
    // The system's version itself contains its own changes.
    expect(containsChangesOf(base, hotfix, hotfix)).toBe(true);
  });

  it('does not when a line of the system is missing, or a line it removed is still there', () => {
    const without = [
      'METHOD total.',
      '  CHECK items IS NOT INITIAL.',
      '  LOOP AT items INTO item.',
      '    sum = sum + item.',
      '  ENDLOOP.',
      'ENDMETHOD.',
    ].join('\n');
    expect(containsChangesOf(base, hotfix, without)).toBe(false);
    const half = without.replace('    sum = sum + item.', '    sum = sum + round( item ).');
    expect(containsChangesOf(base, hotfix, half)).toBe(false);
    const kept = hotfix.replace(
      '    sum = sum + round( item ).',
      '    sum = sum + round( item ).\n    sum = sum + item.',
    );
    expect(containsChangesOf(base, hotfix, kept)).toBe(false);
  });

  it('counts a line as often as it was added', () => {
    const twice = base.replace('  ENDLOOP.', '  ENDLOOP.\n  CLEAR item.\n  CLEAR item.');
    const once = base.replace('  ENDLOOP.', '  ENDLOOP.\n  CLEAR item.');
    expect(containsChangesOf(base, twice, once)).toBe(false);
    expect(containsChangesOf(base, twice, twice)).toBe(true);
  });

  it('holds for a system that changed nothing', () => {
    expect(containsChangesOf(base, base, 'anything')).toBe(true);
  });
});

describe('the comparison of a function group with the system (TEC-06)', () => {
  const group = (body: string) => {
    const [object] = repository(
      groupFiles('ZPROMO', { modules: { ZPROMO_READ: body }, symbols: { '001': 'Text' } }),
    ).objects;
    return object;
  };

  it('names the part that differs, and says that the text elements were not compared', async () => {
    const asked: string[] = [];
    const found = await compareWithSystem(
      {
        source: async (_object: unknown, part: string) => {
          asked.push(part);
          return part.startsWith('module ')
            ? '* changed in the system\n'
            : 'FUNCTION-POOL zpromo.\n';
        },
      } as never,
      [
        {
          type: 'FUGR',
          name: 'ZPROMO',
          kind: 'change',
          base: group('a = 1.'),
          head: group('a = 2.'),
        } as never,
      ],
    );
    expect(asked).toEqual(['include LZPROMOTOP', 'module ZPROMO_READ']);
    expect(
      found.differences.map(({ name, parts }) => [name, parts.map(({ part }) => part)]),
    ).toEqual([['ZPROMO', ['module ZPROMO_READ']]]);
    expect(found.notCompared).toEqual(['FUGR ZPROMO (text elements)']);
  });
});
