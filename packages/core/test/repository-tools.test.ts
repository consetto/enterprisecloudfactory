import { describe, expect, it } from 'vitest';
import {
  callRepositoryTool,
  isRepositoryTool,
  MAX_READ_LINES,
  REPOSITORY_TOOLS,
} from '../src/agents/repository-tools.ts';

const files = new Map([
  [
    'src/zcl_order.clas.abap',
    'CLASS zcl_order DEFINITION.\n  METHODS total.\nENDCLASS.\nCLASS zcl_order IMPLEMENTATION.\n  METHOD total.\n  ENDMETHOD.\nENDCLASS.\n',
  ],
  ['src/zcl_order.clas.testclasses.abap', 'CLASS ltc DEFINITION FOR TESTING.\nENDCLASS.\n'],
  ['docs/design/3-12.md', '# Design\nThe total is the sum.\n'],
  ['long.txt', Array.from({ length: 900 }, (_, index) => `row ${index + 1}`).join('\n')],
]);
const call = (name: string, input: Record<string, unknown> = {}) =>
  callRepositoryTool(files, name, input);

describe('the tools that read the reviewed revision', () => {
  it('are three, and none of them writes', () => {
    expect(REPOSITORY_TOOLS.map((tool) => tool.name)).toEqual([
      'repo_list',
      'repo_read',
      'repo_search',
    ]);
    expect(isRepositoryTool('repo_read')).toBe(true);
    expect(isRepositoryTool('SAPRead')).toBe(false);
    expect(call('repo_write', { path: 'x' })).toEqual({
      text: 'There is no tool "repo_write". Use one of the tools you were given.',
      failed: true,
    });
  });

  it('list the files, all or below a folder', () => {
    expect(call('repo_list').text.split('\n')).toEqual([
      'docs/design/3-12.md (2 lines)',
      'long.txt (900 lines)',
      'src/zcl_order.clas.abap (7 lines)',
      'src/zcl_order.clas.testclasses.abap (2 lines)',
    ]);
    expect(call('repo_list', { under: '/src/' }).text.split('\n')).toHaveLength(2);
    expect(call('repo_list', { under: 'nowhere' })).toEqual({
      text: 'No files below nowhere/',
      failed: false,
    });
    expect(call('repo_list', { under: '../etc' }).failed).toBe(true);
  });

  it('read a file with line numbers, in portions', () => {
    expect(call('repo_read', { path: 'src/zcl_order.clas.abap', from: 5, to: 6 }).text).toBe(
      'src/zcl_order.clas.abap\n5    METHOD total.\n6    ENDMETHOD.\n[lines 5 to 6 of 7. Give "from" to read on.]',
    );
    const first = call('repo_read', { path: 'long.txt' }).text;
    expect(first).toContain(`${MAX_READ_LINES}  row ${MAX_READ_LINES}`);
    expect(first).not.toContain(`row ${MAX_READ_LINES + 1}\n`);
    expect(first).toContain(`[lines 1 to ${MAX_READ_LINES} of 900. Give "from" to read on.]`);
    expect(call('repo_read', { path: 'long.txt', from: 2000 }).text).toBe(
      'long.txt has 900 lines.',
    );
  });

  it('read nothing that is not a file of the revision', () => {
    for (const path of ['../../etc/passwd', '/etc/passwd', 'src/', 'missing.abap']) {
      expect(call('repo_read', { path }).failed).toBe(true);
    }
    expect(call('repo_read', {}).failed).toBe(true);
    // A leading "./" or "/" is how some write a path of the repository.
    expect(call('repo_read', { path: './docs/design/3-12.md' }).failed).toBe(false);
  });

  it('search for a text as it is written, with path and line', () => {
    expect(call('repo_search', { text: 'method total' }).text.split('\n')).toEqual([
      'src/zcl_order.clas.abap:5: METHOD total.',
    ]);
    expect(call('repo_search', { text: 'method total', matchCase: true }).text).toBe(
      'No line of the reviewed revision contains "method total".',
    );
    expect(call('repo_search', { text: 'CLASS', under: 'src' }).text.split('\n')).toHaveLength(6);
    // A text that would be a pattern is searched as text.
    expect(call('repo_search', { text: '.*' }).text).toBe(
      'No line of the reviewed revision contains ".*".',
    );
    expect(call('repo_search', {}).failed).toBe(true);
  });

  it('return a limited number of matches and say so', () => {
    const found = call('repo_search', { text: 'row' }).text.split('\n');
    expect(found).toHaveLength(101);
    expect(found.at(-1)).toBe('[800 more lines match. Search more narrowly.]');
  });
});
