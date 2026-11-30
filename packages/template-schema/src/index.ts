/**
 * Reads a process template from its file (requirement TPL-01).
 *
 * A template is YAML in a strict form, so that it reads the same for everyone: a key occurs once,
 * and YAML's means of reuse (anchors, aliases) and of typing (tags) are refused. What the file
 * may contain is fixed by the published schema next to this file; editors use the same schema for
 * completion and error marks.
 *
 * This reader checks the shape only. Whether a template makes sense, such as whether a stage it
 * returns to exists, is checked by the core domain on what this reader returns.
 */
import { readFileSync } from 'node:fs';
import type { Problem, Template } from '@ecf/core';
import { Ajv2020, type ErrorObject } from 'ajv/dist/2020.js';
import { isMap, isScalar, LineCounter, parseDocument, visit } from 'yaml';

/** The published schema of templates, as JSON Schema. */
export const TEMPLATE_JSON_SCHEMA: Readonly<Record<string, unknown>> = JSON.parse(
  readFileSync(new URL('../template.schema.json', import.meta.url), 'utf8'),
);

/** Templates are small. A file beyond this is not one. */
export const MAX_TEMPLATE_BYTES = 256 * 1024;

/** A problem with the place in the file where it is. */
export interface LocatedProblem extends Problem {
  /** The line in the file, from 1, where it could be determined. */
  readonly line?: number;
}

export interface ReadTemplate {
  /** The template, when the file has the shape of one. */
  readonly template?: Template;
  readonly problems: readonly LocatedProblem[];
  /** The line of a place in the file, for problems found later. */
  locate(path: readonly (string | number)[]): number | undefined;
}

const validate = new Ajv2020({ allErrors: true, strict: true }).compile(TEMPLATE_JSON_SCHEMA);

/** Turns `/stages/0/steps/1` into its parts, with numbers for positions in lists. */
function pathOf(pointer: string): (string | number)[] {
  return pointer
    .split('/')
    .slice(1)
    .map((part) => part.replaceAll('~1', '/').replaceAll('~0', '~'))
    .map((part) => (/^(0|[1-9]\d*)$/.test(part) ? Number(part) : part));
}

const listed = (values: readonly unknown[]) => values.map((value) => `"${value}"`).join(', ');

/** What a rule of the schema says in words a template author reads. */
function messageOf(error: ErrorObject): { path: (string | number)[]; message: string } | undefined {
  const path = pathOf(error.instancePath);
  // Of a choice between forms, the choice reports, not each form that did not fit.
  if (error.schemaPath.includes('/oneOf/')) return undefined;
  const params = error.params as Record<string, unknown>;
  switch (error.keyword) {
    // The branches of a choice by type or channel report for themselves.
    case 'if':
    case 'allOf':
      return undefined;
    case 'oneOf':
      return {
        path,
        message:
          path.at(-1) === 'onReject'
            ? 'Must be "stop", or returnTo with the name of a stage.'
            : 'This is none of the forms allowed here.',
      };
    case 'additionalProperties':
      return {
        path: [...path, String(params.additionalProperty)],
        message: `Unknown key "${params.additionalProperty}".`,
      };
    case 'required':
      return { path, message: `"${params.missingProperty}" is missing.` };
    case 'enum':
      return { path, message: `Must be one of ${listed(params.allowedValues as unknown[])}.` };
    case 'const':
      return { path, message: `Must be "${params.allowedValue}".` };
    case 'type':
      return { path, message: `Must be ${params.type}.` };
    case 'pattern':
      return { path, message: 'Has a form that is not allowed here.' };
    default:
      return { path, message: `${error.message ?? 'Is not valid'}.` };
  }
}

export function readTemplate(text: string): ReadTemplate {
  const none = { locate: () => undefined };
  if (Buffer.byteLength(text, 'utf8') > MAX_TEMPLATE_BYTES) {
    return {
      ...none,
      problems: [{ path: [], message: `The file is larger than ${MAX_TEMPLATE_BYTES} bytes.` }],
    };
  }

  const lines = new LineCounter();
  const document = parseDocument(text, {
    version: '1.2',
    schema: 'core',
    strict: true,
    uniqueKeys: true,
    merge: false,
    lineCounter: lines,
    prettyErrors: false,
  });
  const lineAt = (offset: number | undefined) =>
    offset === undefined ? undefined : lines.linePos(offset).line;
  const problems: LocatedProblem[] = [];
  const add = (message: string, path: readonly (string | number)[], line?: number) =>
    problems.push(line === undefined ? { path, message } : { path, message, line });

  for (const error of [...document.errors, ...document.warnings]) {
    add(
      `This is not the YAML a template is written in: ${error.message}`,
      [],
      lineAt(error.pos[0]),
    );
  }
  visit(document, {
    Alias(_key, node) {
      add('Aliases (*name) are not allowed in a template.', [], lineAt(node.range?.[0]));
    },
    Node(_key, node) {
      if (node.anchor !== undefined) {
        add('Anchors (&name) are not allowed in a template.', [], lineAt(node.range?.[0]));
      }
      if (node.tag !== undefined) {
        add(`Tags (${node.tag}) are not allowed in a template.`, [], lineAt(node.range?.[0]));
      }
    },
  });
  if (problems.length > 0) return { ...none, problems };

  const locate = (path: readonly (string | number)[]): number | undefined => {
    // The deepest place of the path that exists in the file.
    for (let length = path.length; length >= 0; length -= 1) {
      const here = path.slice(0, length);
      const key = here.at(-1);
      const parent = length === 0 ? undefined : document.getIn(here.slice(0, -1), true);
      if (isMap(parent)) {
        const pair = parent.items.find((item) => isScalar(item.key) && item.key.value === key);
        if (pair && isScalar(pair.key)) return lineAt(pair.key.range?.[0]);
        continue;
      }
      const node = length === 0 ? document.contents : document.getIn(here, true);
      const range = (node as { range?: [number, number, number] } | null | undefined)?.range;
      if (range) return lineAt(range[0]);
    }
    return undefined;
  };

  const content: unknown = document.toJS({ maxAliasCount: 0 });
  if (!validate(content)) {
    const seen = new Set<string>();
    for (const error of validate.errors ?? []) {
      const found = messageOf(error);
      if (!found) continue;
      const key = `${found.path.join('/')}\n${found.message}`;
      if (seen.has(key)) continue;
      seen.add(key);
      add(found.message, found.path, locate(found.path));
    }
    // In the order of the file; problems of one line in the order they were found.
    const order = new Map(problems.map((problem, index) => [problem, index]));
    problems.sort(
      (a, b) =>
        (a.line ?? 0) - (b.line ?? 0) || (order.get(a) as number) - (order.get(b) as number),
    );
    return { problems, locate };
  }
  return { template: content as Template, problems: [], locate };
}
