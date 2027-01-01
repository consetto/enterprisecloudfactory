import { describe, expect, it } from 'vitest';
import { DEFAULT_ABAPLINT_CONFIG, lintAbap } from '../src/index.ts';

const GOOD = `CLASS zcl_tax DEFINITION PUBLIC FINAL CREATE PUBLIC.
  PUBLIC SECTION.
    METHODS tax
      IMPORTING amount        TYPE i
      RETURNING VALUE(result) TYPE i.
ENDCLASS.
CLASS zcl_tax IMPLEMENTATION.
  METHOD tax.
    result = amount * 19 / 100.
  ENDMETHOD.
ENDCLASS.
`;
const BAD = `CLASS zcl_bad DEFINITION PUBLIC.
  PUBLIC SECTION.
    METHODS run.
ENDCLASS.
CLASS zcl_bad IMPLEMENTATION.
  METHOD run.
    DATA unused TYPE i.
    WRITE undefined_variable.
  ENDMETHOD.
ENDCLASS.
`;
const files = (more: Record<string, string> = {}) =>
  new Map(Object.entries({ 'src/zcl_tax.clas.abap': GOOD, ...more }));

describe('abaplint on the files of a revision', () => {
  it('finds nothing in code that is in order, with the configuration delivered with ECF', () => {
    const result = lintAbap({ files: files() });
    expect(result).toMatchObject({
      ran: true,
      reason: null,
      findings: [],
      files: 1,
      configuration: 'default',
    });
    expect(result.version).toMatch(/^\d+\.\d+\.\d+$/);
  });

  it('names the file, the line and the rule of what is wrong, most serious rule first by place', () => {
    const { findings } = lintAbap({ files: files({ 'src/zcl_bad.clas.abap': BAD }) });
    expect(findings).toContainEqual({
      path: 'src/zcl_bad.clas.abap',
      line: 8,
      rule: 'check_syntax',
      severity: 'error',
      message: expect.stringContaining('undefined_variable'),
    });
    expect(findings.every((finding) => finding.path === 'src/zcl_bad.clas.abap')).toBe(true);
  });

  it('says of a type abaplint does not know that it was not checked, and not that it is wrong', () => {
    const { findings } = lintAbap({
      files: files({
        'src/zf_sum.dsfd.acds': 'define scalar function zf_sum returns abap.int4;\n',
        'src/z_cache.desd.json': '{}\n',
      }),
    });
    expect(findings.map(({ path, severity }) => [path, severity])).toEqual([
      ['src/z_cache.desd.json', 'info'],
      ['src/zf_sum.dsfd.acds', 'info'],
    ]);
    expect(findings[0]?.message).toContain('did not check it');
  });

  it('finds code that cannot be parsed', () => {
    const { findings } = lintAbap({
      files: files({
        'src/zcl_broken.clas.abap': 'CLASS zcl_broken DEFINITION PUBLIC.\n  METHODS.\n',
      }),
    });
    expect(findings.some((finding) => finding.rule === 'parser_error')).toBe(true);
  });

  it('uses the configuration of the repository, with its rules and their severities', () => {
    const config = JSON.stringify({
      global: { files: '/src/**/*.*' },
      syntax: { version: 'v757', errorNamespace: '^Z' },
      rules: { line_length: { length: 40, severity: 'Warning' } },
    });
    const result = lintAbap({ files: files(), config });
    expect(result.configuration).toBe('repository');
    expect(result.findings.length).toBeGreaterThan(0);
    expect(result.findings.every((finding) => finding.rule === 'line_length')).toBe(true);
    expect(result.findings[0]?.severity).toBe('warning');
  });

  it('says so when the configuration cannot be read, and reports nothing as checked', () => {
    const result = lintAbap({ files: files(), config: '{ this is no json' });
    expect(result.ran).toBe(false);
    expect(result.reason).toContain('The abaplint configuration cannot be read');
    expect(result.findings).toEqual([]);
  });

  it('delivers a configuration that is valid JSON and checks syntax', () => {
    const config = JSON.parse(DEFAULT_ABAPLINT_CONFIG) as { rules: Record<string, unknown> };
    expect(config.rules.check_syntax).toBe(true);
    expect(config.rules.parser_error).toBe(true);
  });
});
