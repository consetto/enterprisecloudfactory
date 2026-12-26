/**
 * The texts of the UI (app/ecf/webapp/i18n/i18n.properties) and the places that name them.
 *
 * A text that is named and not defined shows as its key on the page, and nothing fails: UI5
 * returns the key. So the names are compared here, from the sources, without a browser.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { APPROACHES, ROLE_NAMES, VERDICTS } from '@ecf/core';
import { describe, expect, it } from 'vitest';
import {
  CLEAN_CORE_LEVELS,
  EFFORT_CLASSES,
  FINDING_SEVERITIES,
} from '../../packages/core/src/agents/requirement-review.ts';
import type { SystemRole } from '../../srv/systems/connection.ts';
import { NOTIFICATION_KINDS } from '../../srv/ui/notifications.ts';
import type { StepState } from '../../srv/ui/requirements.ts';

const ROOT = join(import.meta.dirname, '..', '..');
const UI = join(ROOT, 'app', 'ecf');
const WEBAPP = join(UI, 'webapp');

const filesIn = (folder: string): string[] =>
  readdirSync(folder).flatMap((name) => {
    const path = join(folder, name);
    return statSync(path).isDirectory() ? filesIn(path) : [path];
  });
const sources = filesIn(WEBAPP).filter((path) => /\.(ts|js|xml|json|html)$/.test(path));
const read = (path: string) => readFileSync(path, 'utf8');
const KEY = '[A-Za-z][A-Za-z0-9_.-]*';

/** The texts as the file defines them, with every key that stands there more than once. */
function texts(): { defined: Map<string, string>; twice: string[] } {
  const defined = new Map<string, string>();
  const twice: string[] = [];
  for (const line of read(join(WEBAPP, 'i18n', 'i18n.properties')).split('\n')) {
    const found = new RegExp(`^(${KEY})\\s*=(.*)$`).exec(line);
    if (!found) continue;
    const [, key, text] = found as unknown as [string, string, string];
    if (defined.has(key)) twice.push(key);
    defined.set(key, text);
  }
  return { defined, twice };
}

/** The keys a source names where only a key can stand, each with the file that names it. */
function named(): Map<string, string> {
  const out = new Map<string, string>();
  const note = (key: string | undefined, path: string) => {
    if (key !== undefined) out.set(key, relative(ROOT, path));
  };
  const places = [...sources, join(UI, 'annotations.cds')];
  for (const path of places) {
    const source = read(path);
    // A binding of a view, of the manifest or of an annotation.
    for (const found of source.matchAll(new RegExp(`i18n>(${KEY})`, 'g'))) note(found[1], path);
    if (path.endsWith('manifest.json')) {
      for (const found of source.matchAll(new RegExp(`\\{\\{(${KEY})\\}\\}`, 'g'))) {
        note(found[1], path);
      }
    }
    if (!path.endsWith('.ts')) continue;
    // A call that asks for a text: every key written between its brackets, also the two of a
    // choice. The values that go into the text are no literals of this form.
    for (const call of source.matchAll(/\b(?:text|getText)\(([^()]*(?:\([^()]*\)[^()]*)*)\)/g)) {
      // What a value is compared with is no key.
      const first = ((call[1] ?? '').split(/,(?![^(]*\))/)[0] ?? '').replace(
        /[!=]==?\s*'[^']*'/g,
        '',
      );
      for (const found of first.matchAll(new RegExp(`'(${KEY})'`, 'g'))) note(found[1], path);
    }
    // The text of a page for something that is not there.
    for (const found of source.matchAll(
      new RegExp(`\\b(?:problemText|problem)\\([^;]*?,\\s*'(${KEY})'\\s*,?\\s*\\)`, 'g'),
    )) {
      note(found[1], path);
    }
  }
  return out;
}

/** Every value of a list, so that the compiler says when the list of the backend has grown. */
const all = <T extends string>(values: Record<T, true>): T[] => Object.keys(values) as T[];

/**
 * The texts whose key is put together while the page runs: a word for a value the backend
 * sends. Each group with the values the backend can send.
 */
const WORDS: Record<string, readonly string[]> = {
  ecfRole: ROLE_NAMES,
  notifyKind: NOTIFICATION_KINDS,
  verdict: VERDICTS,
  approach: APPROACHES,
  weight: FINDING_SEVERITIES,
  effort: EFFORT_CLASSES,
  cleanCore: CLEAN_CORE_LEVELS,
  step: all<StepState>({
    done: true,
    current: true,
    waiting: true,
    failed: true,
    todo: true,
    skipped: true,
    stopped: true,
  }),
  role: all<SystemRole>({ sandbox: true, development: true }),
  // As the page of a feature takes them from the backend (srv/ui/features.ts).
  change: ['added', 'modified', 'removed', 'renamed'],
  pull: ['open', 'merged', 'closed'],
  deployed: ['deployed', 'restored'],
};

/** Texts nothing shows any more. Each is to be taken out of the file; none is to be added. */
const SHOWN_NOWHERE: string[] = [];

describe('the texts of the UI', () => {
  it('are there for every key a view, the manifest, an annotation or a page names', () => {
    const { defined } = texts();
    const names = named();
    // The comparison is of something: the views and the pages name some hundred texts.
    expect(names.size).toBeGreaterThan(250);
    for (const place of ['manifest.json', '.view.xml', '.controller.ts', 'shell/init.ts']) {
      expect(
        [...names.values()].some((path) => path.endsWith(place)),
        place,
      ).toBe(true);
    }
    const missing = [...names]
      .filter(([key]) => !defined.has(key))
      .map(([key, path]) => `${key} (${path})`);
    expect(missing).toEqual([]);
  });

  it('have a word for every value the backend sends where a page shows a word for it', () => {
    const { defined } = texts();
    const code = sources
      .filter((path) => path.endsWith('.ts'))
      .map(read)
      .join('\n');
    for (const [group, values] of Object.entries(WORDS)) {
      // The group is one a page asks for: by `word('group', …)` or by a key it puts together.
      expect(
        code.includes(`word('${group}'`) || code.includes(`\`${group}.\${`),
        `a page that asks for a word of "${group}"`,
      ).toBe(true);
      expect(
        values.map((value) => `${group}.${value}`).filter((key) => !defined.has(key)),
        group,
      ).toEqual([]);
      // And no word for a value that is none: it would never be shown.
      const words = [...defined.keys()].filter((key) => key.startsWith(`${group}.`));
      expect(words.sort(), group).toEqual(values.map((value) => `${group}.${value}`).sort());
    }
    // Every group a page asks for is one of the list above.
    const asked = new Set<string>();
    for (const found of code.matchAll(/\bword\('([A-Za-z]+)'/g)) asked.add(found[1] as string);
    for (const found of code.matchAll(/`([A-Za-z]+)\.\$\{/g)) asked.add(found[1] as string);
    expect([...asked].filter((group) => !(group in WORDS))).toEqual([]);
  });

  it('are each defined once, say something, and are shown somewhere', () => {
    const { defined, twice } = texts();
    expect(twice).toEqual([]);
    expect([...defined].filter(([, text]) => text.trim() === '').map(([key]) => key)).toEqual([]);
    const everything = sources.map(read).join('\n');
    const grouped = (key: string) =>
      Object.keys(WORDS).some((group) => key.startsWith(`${group}.`));
    const quoted = (key: string) =>
      ["'", '"', '`'].some((quote) => everything.includes(`${quote}${key}${quote}`));
    const unused = [...defined.keys()].filter(
      (key) =>
        !grouped(key) &&
        !quoted(key) &&
        !everything.includes(`i18n>${key}`) &&
        !everything.includes(`{{${key}}}`),
    );
    expect(unused).toEqual(SHOWN_NOWHERE);
  });
});
