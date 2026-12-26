import { describe, expect, it } from 'vitest';
import csvCell from '../../app/ecf/webapp/csv.ts';

describe('a cell of the export of the audit record', () => {
  it('is quoted, with the quotes in it doubled', () => {
    expect(csvCell('project.connected')).toBe('"project.connected"');
    expect(csvCell('{"name":"Orders"}')).toBe('"{""name"":""Orders""}"');
    expect(csvCell(42)).toBe('"42"');
    expect(csvCell(null)).toBe('""');
    expect(csvCell(undefined)).toBe('""');
  });

  it('is not worked out as a formula by a program for tables', () => {
    for (const start of ['=', '+', '-', '@', '\t', '\r']) {
      expect(csvCell(`${start}HYPERLINK("https://example.com")`)).toBe(
        `"'${start}HYPERLINK(""https://example.com"")"`,
      );
    }
    // Only at the start: an address or a text with a sign inside stays as it is.
    expect(csvCell('lead@example.com')).toBe('"lead@example.com"');
    expect(csvCell('a=b')).toBe('"a=b"');
  });
});
