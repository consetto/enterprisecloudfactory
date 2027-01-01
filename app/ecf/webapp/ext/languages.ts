import type * as Monaco from 'monaco-editor';

/** The language of a file of an ABAP repository, as the editor names it. */
export function languageOf(path: string): string {
  const name = path.toLowerCase();
  if (name.endsWith('.abap')) return 'abap';
  if (/\.(asddls|asdcls|asbdef|acds|asdtdc)$/.test(name)) return 'cds';
  if (name.endsWith('.xml')) return 'xml';
  if (/\.ya?ml$/.test(name)) return 'yaml';
  if (/\.(md|markdown)$/.test(name)) return 'markdown';
  return 'plaintext';
}

const CDS_KEYWORDS = [
  'define',
  'view',
  'entity',
  'as',
  'select',
  'from',
  'key',
  'association',
  'to',
  'on',
  'where',
  'root',
  'composition',
  'of',
  'projection',
  'redirected',
  'parent',
  'child',
  'case',
  'when',
  'then',
  'else',
  'end',
  'cast',
  'and',
  'or',
  'not',
  'inner',
  'left',
  'outer',
  'join',
  'union',
  'group',
  'by',
  'having',
  'extend',
  'with',
  'parameters',
  'abstract',
  'custom',
  'role',
  'grant',
  'managed',
  'unmanaged',
  'implementation',
  'in',
  'class',
  'behavior',
  'for',
  'alias',
  'create',
  'update',
  'delete',
  'draft',
  'action',
  'determination',
  'validation',
  'field',
  'readonly',
  'mandatory',
  'lock',
  'master',
  'authorization',
  'etag',
  'persistent',
  'table',
  'strict',
];

/** A small grammar for CDS, which the editor does not bring (spike SP-5). */
export function registerCds(monaco: typeof Monaco): void {
  if (monaco.languages.getLanguages().some((language) => language.id === 'cds')) return;
  monaco.languages.register({ id: 'cds' });
  monaco.languages.setMonarchTokensProvider('cds', {
    ignoreCase: true,
    keywords: CDS_KEYWORDS,
    tokenizer: {
      root: [
        [/@[\w.]+/, 'annotation'],
        [/\/\/.*$/, 'comment'],
        [/\/\*/, 'comment', '@comment'],
        [/'[^']*'/, 'string'],
        [/\d+/, 'number'],
        [/[a-z_$][\w$]*/, { cases: { '@keywords': 'keyword', '@default': 'identifier' } }],
        [/[{}()[\]:;,.=<>]/, 'delimiter'],
      ],
      comment: [
        [/\*\//, 'comment', '@pop'],
        [/./, 'comment'],
      ],
    },
  });
}
