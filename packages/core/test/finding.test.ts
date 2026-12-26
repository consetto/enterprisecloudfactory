import { describe, expect, it } from 'vitest';
import { type Finding, outcomeOfFindings, type Severity } from '../src/index.ts';

const finding = (severity: Severity): Finding => ({
  severity,
  check: 'abaplint',
  rule: 'unused_variables',
  object: 'CLAS ZCL_ORDER',
  path: 'src/zcl_order.clas.abap',
  line: 12,
  message: 'The variable lv_total is never used.',
});

describe('what the findings of the checks mean at the gate of their stage (COD-08)', () => {
  it('passes with no finding when every check ran', () => {
    expect(outcomeOfFindings([], ['error'], true)).toBe('passed');
  });

  it('passes with findings of severities that do not block', () => {
    const findings = [finding('warning'), finding('info')];
    expect(outcomeOfFindings(findings, ['error'], true)).toBe('passed');
  });

  it('is blocked by one finding of a blocking severity among others', () => {
    const findings = [finding('info'), finding('warning'), finding('error')];
    expect(outcomeOfFindings(findings, ['error'], true)).toBe('blocked');
  });

  it('is blocked by a warning where the template lets warnings block', () => {
    expect(outcomeOfFindings([finding('warning')], ['error', 'warning'], true)).toBe('blocked');
    expect(outcomeOfFindings([finding('warning')], ['error'], true)).toBe('passed');
  });

  it('is never read as passed when a check did not run, with or without findings', () => {
    expect(outcomeOfFindings([], ['error'], false)).toBe('incomplete');
    expect(outcomeOfFindings([finding('warning')], ['error'], false)).toBe('incomplete');
  });

  it('is blocked, not incomplete, by a blocking finding of the checks that did run', () => {
    expect(outcomeOfFindings([finding('error')], ['error'], false)).toBe('blocked');
  });

  it('is blocked by nothing where the template names no blocking severity', () => {
    expect(outcomeOfFindings([finding('error')], [], true)).toBe('passed');
    expect(outcomeOfFindings([finding('error')], [], false)).toBe('incomplete');
  });
});
