import { describe, expect, it } from 'vitest';
import { wordsOf } from '../../srv/search.ts';

describe('the words of a search', () => {
  it('are taken one by one, whatever blanks stand between them, and each once', () => {
    expect(wordsOf('  net   amount\tnet ')).toEqual(['net', 'amount']);
    expect(wordsOf(' ')).toEqual([]);
  });

  it('are one where they stand in quotation marks', () => {
    expect(wordsOf('"net amount" tax')).toEqual(['net amount', 'tax']);
    expect(wordsOf('"a \\"b\\" c"')).toEqual(['a "b" c']);
    expect(wordsOf('""')).toEqual([]);
  });

  it('keep a quotation mark that is not closed, and are not more than a search can use', () => {
    expect(wordsOf('"net amount')).toEqual(['"net', 'amount']);
    expect(wordsOf(Array.from({ length: 50 }, (_, index) => `w${index}`).join(' '))).toHaveLength(
      20,
    );
  });
});
