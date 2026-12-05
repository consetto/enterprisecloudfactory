import { describe, expect, it } from 'vitest';
import { diffLines, diffSize, linesOf, numbered, renderDiff } from '../src/text/diff.ts';

const before = [
  'METHOD total.',
  '  DATA sum TYPE i.',
  '  LOOP AT items INTO item.',
  '    sum = sum + item.',
  '  ENDLOOP.',
  '  result = sum.',
  'ENDMETHOD.',
].join('\n');
const after = [
  'METHOD total.',
  '  DATA sum TYPE i.',
  '  LOOP AT items INTO item.',
  '    CHECK item > 0.',
  '    sum = sum + item.',
  '  ENDLOOP.',
  '  result = sum * 2.',
  'ENDMETHOD.',
].join('\n');

describe('the difference of two texts by line', () => {
  it('numbers every line in the old and in the new text', () => {
    const lines = diffLines(before, after);
    expect(diffSize(lines)).toEqual({ added: 2, removed: 1 });
    expect(lines.filter((line) => line.kind !== 'same')).toEqual([
      { kind: 'added', text: '    CHECK item > 0.', oldLine: null, newLine: 4 },
      { kind: 'removed', text: '  result = sum.', oldLine: 6, newLine: null },
      { kind: 'added', text: '  result = sum * 2.', oldLine: null, newLine: 7 },
    ]);
    // Read in order, the new lines are the new text and the old lines the old one.
    expect(lines.filter((line) => line.newLine !== null).map((line) => line.text)).toEqual(
      linesOf(after),
    );
    expect(lines.filter((line) => line.oldLine !== null).map((line) => line.text)).toEqual(
      linesOf(before),
    );
  });

  it('is shown with the line numbers of the new text and some lines around a change', () => {
    expect(renderDiff(diffLines(before, after), 1)).toBe(
      [
        '3     LOOP AT items INTO item.',
        '4 +     CHECK item > 0.',
        '5       sum = sum + item.',
        '6     ENDLOOP.',
        '  -   result = sum.',
        '7 +   result = sum * 2.',
        '8   ENDMETHOD.',
      ].join('\n'),
    );
    expect(renderDiff(diffLines(before, before))).toBe('');
  });

  it('separates changes that lie apart', () => {
    const long = Array.from({ length: 30 }, (_, index) => `line ${index + 1}`);
    const changed = long.map((line, index) => (index === 2 || index === 25 ? `${line}!` : line));
    const shown = renderDiff(diffLines(long.join('\n'), changed.join('\n')), 1).split('\n');
    expect(shown).toContain('...');
    expect(shown.filter((line) => line.includes('+'))).toEqual([' 3 + line 3!', '26 + line 26!']);
  });

  it('takes line ends of every kind, and a new or an emptied text', () => {
    expect(diffSize(diffLines('a\r\nb\r\n', 'a\nb'))).toEqual({ added: 0, removed: 0 });
    expect(diffLines('', 'a\nb').map((line) => line.kind)).toEqual(['added', 'added']);
    expect(diffLines('a\nb', '').map((line) => line.kind)).toEqual(['removed', 'removed']);
  });

  it('stays correct for texts that differ in very many lines', () => {
    const old = Array.from({ length: 2500 }, (_, index) => `old ${index}`).join('\n');
    const now = Array.from({ length: 2500 }, (_, index) => `new ${index}`).join('\n');
    const lines = diffLines(`start\n${old}\nend`, `start\n${now}\nend`);
    expect(diffSize(lines)).toEqual({ added: 2500, removed: 2500 });
    expect(lines.at(0)).toMatchObject({ kind: 'same', text: 'start' });
    expect(lines.at(-1)).toMatchObject({ kind: 'same', text: 'end', oldLine: 2502, newLine: 2502 });
  });

  it('numbers the lines of a text from where it is told', () => {
    expect(numbered(['a', 'b'], 9)).toBe(' 9  a\n10  b');
  });
});
