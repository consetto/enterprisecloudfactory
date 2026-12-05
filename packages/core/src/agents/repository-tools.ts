/**
 * The tools with which a reviewing agent reads the repository (requirements D47, AI-06;
 * architecture AD-19).
 *
 * They work on the text files of one revision that ECF has loaded: the reviewed commit. They
 * list, read and search, and nothing else. No tool takes a pattern that is run as an expression,
 * and no tool reaches anything outside the files it was given: a path is a key of that set of
 * files or it is nothing.
 */
import { linesOf, numbered } from '../text/diff.ts';
import type { AgentTools } from './port.ts';

/** What one call returns at most, in characters and in entries. */
export const MAX_TOOL_CHARACTERS = 20_000;
export const MAX_READ_LINES = 400;
export const MAX_LISTED = 500;
export const MAX_MATCHES = 100;

export const REPOSITORY_TOOL_NAMES = ['repo_list', 'repo_read', 'repo_search'] as const;

type Definitions = AgentTools['definitions'];

export const REPOSITORY_TOOLS: Definitions = [
  {
    name: 'repo_list',
    description:
      'Lists the text files of the reviewed revision of the repository, each with its number of lines. Give a folder to list only the files below it.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        under: {
          type: 'string',
          description: 'A folder, for example "src/" or "docs/design/". All files when left out.',
        },
      },
    },
  },
  {
    name: 'repo_read',
    description: `Reads one file of the reviewed revision, with line numbers. At most ${MAX_READ_LINES} lines a call: give "from" to read on.`,
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['path'],
      properties: {
        path: { type: 'string', description: 'The path as repo_list writes it.' },
        from: {
          type: 'integer',
          minimum: 1,
          description: 'The first line to read. 1 when left out.',
        },
        to: { type: 'integer', minimum: 1, description: 'The last line to read.' },
      },
    },
  },
  {
    name: 'repo_search',
    description: `Searches the files of the reviewed revision for a text, and returns the lines that contain it with path and line number, at most ${MAX_MATCHES}. The text is searched as it is written, not as a pattern.`,
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['text'],
      properties: {
        text: { type: 'string', description: 'The text to find, for example a method name.' },
        under: { type: 'string', description: 'Search only below this folder.' },
        matchCase: {
          type: 'boolean',
          description: 'Whether upper and lower case must match. They need not when left out.',
        },
      },
    },
  },
];

type Outcome = { readonly text: string; readonly failed: boolean };

const failed = (text: string): Outcome => ({ text, failed: true });

function cut(text: string): string {
  return text.length <= MAX_TOOL_CHARACTERS
    ? text
    : `${text.slice(0, MAX_TOOL_CHARACTERS)}\n[cut: ${text.length - MAX_TOOL_CHARACTERS} more characters. Ask more narrowly.]`;
}

/** A folder as a prefix of paths: without a leading `/` or `./`, with a trailing `/`. */
function prefixOf(under: unknown): string | Outcome {
  if (under === undefined || under === '' || under === '/' || under === '.') return '';
  if (typeof under !== 'string') return failed('"under" must be a folder as text.');
  const folder = under.replace(/^(\.?\/)+/, '').replace(/\/+$/, '');
  if (folder.split('/').includes('..')) return failed('A folder cannot contain "..".');
  return folder === '' ? '' : `${folder}/`;
}

/**
 * Carries out one call of a repository tool.
 *
 * @param files The text files of the reviewed revision, by path.
 */
export function callRepositoryTool(
  files: ReadonlyMap<string, string>,
  name: string,
  input: Readonly<Record<string, unknown>>,
): Outcome {
  if (name === 'repo_list') {
    const prefix = prefixOf(input.under);
    if (typeof prefix !== 'string') return prefix;
    const paths = [...files.keys()].filter((path) => path.startsWith(prefix)).sort();
    if (paths.length === 0) {
      return {
        text: prefix === '' ? 'The revision has no text files.' : `No files below ${prefix}`,
        failed: false,
      };
    }
    const lines = paths
      .slice(0, MAX_LISTED)
      .map((path) => `${path} (${linesOf(files.get(path) ?? '').length} lines)`);
    if (paths.length > MAX_LISTED) {
      lines.push(`[${paths.length - MAX_LISTED} more files. Give a folder to list fewer.]`);
    }
    return { text: cut(lines.join('\n')), failed: false };
  }

  if (name === 'repo_read') {
    if (typeof input.path !== 'string') return failed('"path" is missing.');
    const path = input.path.replace(/^(\.?\/)+/, '');
    const content = files.get(path);
    if (content === undefined) {
      return failed(
        `The reviewed revision has no text file "${path}". Use repo_list to see the files.`,
      );
    }
    const lines = linesOf(content);
    const from = typeof input.from === 'number' && input.from >= 1 ? Math.floor(input.from) : 1;
    const asked =
      typeof input.to === 'number' && input.to >= from ? Math.floor(input.to) : lines.length;
    const to = Math.min(asked, lines.length, from + MAX_READ_LINES - 1);
    if (from > lines.length) {
      return { text: `${path} has ${lines.length} lines.`, failed: false };
    }
    const shown = numbered(lines.slice(from - 1, to), from);
    const more =
      to < lines.length
        ? `\n[lines ${from} to ${to} of ${lines.length}. Give "from" to read on.]`
        : '';
    return { text: cut(`${path}\n${shown}${more}`), failed: false };
  }

  if (name === 'repo_search') {
    if (typeof input.text !== 'string' || input.text === '') return failed('"text" is missing.');
    const prefix = prefixOf(input.under);
    if (typeof prefix !== 'string') return prefix;
    const matchCase = input.matchCase === true;
    const wanted = matchCase ? input.text : input.text.toLowerCase();
    const matches: string[] = [];
    let further = 0;
    for (const path of [...files.keys()].filter((each) => each.startsWith(prefix)).sort()) {
      linesOf(files.get(path) ?? '').forEach((line, index) => {
        if (!(matchCase ? line : line.toLowerCase()).includes(wanted)) return;
        if (matches.length < MAX_MATCHES) {
          matches.push(`${path}:${index + 1}: ${line.trim().slice(0, 300)}`);
        } else {
          further += 1;
        }
      });
    }
    if (matches.length === 0) {
      return {
        text: `No line of the reviewed revision contains "${input.text.slice(0, 200)}"${prefix === '' ? '' : ` below ${prefix}`}.`,
        failed: false,
      };
    }
    if (further > 0) matches.push(`[${further} more lines match. Search more narrowly.]`);
    return { text: cut(matches.join('\n')), failed: false };
  }

  return failed(`There is no tool "${name}". Use one of the tools you were given.`);
}

/** Whether a tool is one of the repository's. */
export function isRepositoryTool(name: string): boolean {
  return (REPOSITORY_TOOL_NAMES as readonly string[]).includes(name);
}
