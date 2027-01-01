import { describe, expect, it } from 'vitest';
import { type RepositoryObject, textElements } from '../src/index.ts';

const program = (item: unknown): RepositoryObject =>
  ({ type: 'PROG', name: 'ZPROMO_REPORT', values: { TPOOL: { item } } }) as never;

describe('the text elements of a program', () => {
  it('are read from the rows abapGit keeps, each by its kind', () => {
    expect(
      textElements(
        program([
          { ID: 'H', KEY: '002', ENTRY: 'Second column' },
          { ID: 'I', KEY: '002', ENTRY: 'Price', LENGTH: '10' },
          { ID: 'I', KEY: '001', ENTRY: 'Campaign', LENGTH: '8' },
          { ID: 'R', ENTRY: 'The title is the description' },
          { ID: 'S', KEY: 'P_CAMP', ENTRY: 'Campaign', LENGTH: '16' },
          { ID: 'S', KEY: 'P_BUKRS', ENTRY: 'Company Code', LENGTH: '20', SPLIT: 'D' },
          { ID: 'T', ENTRY: 'Promotions' },
        ]),
      ),
    ).toEqual({
      symbols: [
        { key: '001', text: 'Campaign', length: 8 },
        { key: '002', text: 'Price', length: 10 },
      ],
      selections: [
        { name: 'P_BUKRS', text: '', fromDictionary: true },
        { name: 'P_CAMP', text: 'Campaign', fromDictionary: false },
      ],
      headings: ['Promotions', '', 'Second column'],
    });
  });

  it('are empty where the file has none, and read where it has one row only', () => {
    expect(textElements(program(undefined))).toEqual({ symbols: [], selections: [], headings: [] });
    expect(textElements(program({ ID: 'I', KEY: '001', ENTRY: 'One' })).symbols).toEqual([
      { key: '001', text: 'One', length: 3 },
    ]);
  });
});
