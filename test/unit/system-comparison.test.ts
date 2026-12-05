import { describe, expect, it } from 'vitest';
import { containsChangesOf } from '../../srv/systems/comparison.ts';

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
