/**
 * Whether the SAP system still holds the objects of a change as the branch started from them
 * (requirements TEC-06, D48).
 *
 * A branch is written against a revision in git. When someone changed an object directly in the
 * system since, deploying the branch would overwrite that work. ECF finds this without an agent:
 * it reads the active source of each object the change touches and compares it with git. What the
 * difference means, which side to take or how to combine them, is for the review to judge.
 *
 * A difference is settled when the change contains what was done in the system: every line the
 * system added, and none it removed. Then nothing is lost, and the review hears of it as a fact.
 *
 * Compared are the objects whose files are the source the system holds: classes, interfaces, CDS
 * objects, behaviour and service definitions. An object that is written from values, such as a
 * domain or a table, is named as not compared.
 */
import { type RepositoryObject, SOURCE_TYPES, sourceObject } from '@ecf/abapgit';
import { diffLines, renderDiff, type SystemSession } from '@ecf/core';
import type { ChangedObject } from '../git/change.ts';

/** The difference of one part is shown up to this many characters. */
const MAX_DIFFERENCE_CHARACTERS = 20_000;

export interface SystemDifference {
  readonly type: string;
  readonly name: string;
  /** What ECF found, in one sentence. */
  readonly finding: string;
  /** The difference from the revision in git the branch started from to the system, by part. */
  readonly parts: readonly { readonly part: string; readonly difference: string }[];
}

export interface SystemComparison {
  /** How many objects were compared. */
  readonly compared: number;
  readonly differences: readonly SystemDifference[];
  /**
   * Objects the system holds in another version than git, whose changes in the system the
   * reviewed change contains: deploying it loses nothing. As `TYPE NAME`.
   */
  readonly takenOver: readonly string[];
  /** Objects of types ECF does not compare, as `TYPE NAME`. */
  readonly notCompared: readonly string[];
  /**
   * Objects that could not be compared although they should have been, each with the reason:
   * their files in git cannot be read as source.
   */
  readonly failed: readonly string[];
}

/**
 * The system could not be asked for an object: it gave no answer, or refused the read. Nothing a
 * change to the code would repair, so the comparison ends with it and is made again later.
 */
export class SystemNotAsked extends Error {}

/**
 * Source as it is compared: line ends alike, nothing at the end of lines and of the text. A part
 * of a class that nobody wrote holds a few comment lines the system put there (`*"* use this
 * source file for ...`); abapGit writes no file for it, so it counts as empty.
 */
export function normal(source: string | null | undefined): string {
  const text = (source ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+$/gm, '')
    .replace(/\n+$/, '');
  return text.split('\n').every((line) => line.startsWith('*"*')) ? '' : text;
}

/**
 * Whether a text holds everything the system changed against the revision the branch started
 * from: every line the system added is in it as often, and every line the system removed is
 * gone from it as often. Then deploying the text loses nothing of what was done in the system.
 * Lines are compared without the blanks around them; where they stand is not compared.
 */
export function containsChangesOf(base: string, system: string, text: string): boolean {
  const count = (source: string) => {
    const lines = new Map<string, number>();
    for (const line of source.split('\n')) {
      const key = line.trim();
      if (key !== '') lines.set(key, (lines.get(key) ?? 0) + 1);
    }
    return lines;
  };
  const before = count(base);
  const there = count(system);
  const now = count(text);
  for (const line of new Set([...before.keys(), ...there.keys()])) {
    const inSystem = (there.get(line) ?? 0) - (before.get(line) ?? 0);
    const inText = (now.get(line) ?? 0) - (before.get(line) ?? 0);
    if (inSystem > 0 && inText < inSystem) return false;
    if (inSystem < 0 && inText > inSystem) return false;
  }
  return true;
}

function includesOf(object: RepositoryObject | undefined): Map<string, string> | string {
  if (!object) return new Map();
  const translated = sourceObject(object);
  if ('problems' in translated) return translated.problems.join(' ');
  return new Map(translated.value.includes.map((part) => [part.include, part.source]));
}

function cut(text: string): string {
  return text.length <= MAX_DIFFERENCE_CHARACTERS
    ? text
    : `${text.slice(0, MAX_DIFFERENCE_CHARACTERS)}\n[cut: ${text.length - MAX_DIFFERENCE_CHARACTERS} more characters]`;
}

/**
 * @param session A connection to the system that reads.
 * @param objects The objects the change touches.
 * @throws {SystemNotAsked} When the system could not be asked for one of the objects.
 */
export async function compareWithSystem(
  session: SystemSession,
  objects: readonly ChangedObject[],
): Promise<SystemComparison> {
  const differences: SystemDifference[] = [];
  const notCompared: string[] = [];
  const failed: string[] = [];
  const takenOver: string[] = [];
  let compared = 0;

  for (const object of objects) {
    const label = `${object.type} ${object.name}`;
    if (!SOURCE_TYPES.includes(object.type)) {
      notCompared.push(label);
      continue;
    }
    const base = includesOf(object.base);
    const head = includesOf(object.head);
    if (typeof base === 'string' || typeof head === 'string') {
      failed.push(`${label}: its files could not be read as source (${base}${head})`);
      continue;
    }
    const parts: { part: string; difference: string }[] = [];
    let inSystem = false;
    let contained = false;
    for (const part of new Set([...base.keys(), ...head.keys()])) {
      let held: string | null;
      try {
        held = await session.source(object, part);
      } catch (error) {
        // Not a part of the change that is missing: the object is not judged without the system.
        throw new SystemNotAsked((error as Error).message);
      }
      const system = normal(held);
      if (system !== '') inSystem = true;
      const before = normal(base.get(part));
      const after = normal(head.get(part));
      // As the branch started from it, or already as the change has it: nothing would be lost.
      if (system === before || system === after) continue;
      // The change took over what was done in the system: nothing would be lost either.
      if (object.kind === 'change' && containsChangesOf(before, system, after)) {
        contained = true;
        continue;
      }
      parts.push({
        part,
        difference: cut(renderDiff(diffLines(before, system)) || '(no text)'),
      });
    }
    compared += 1;
    if (parts.length === 0) {
      if (contained) takenOver.push(label);
      continue;
    }
    const finding =
      object.kind === 'create'
        ? `${label} is new in the change, but the system already has an object of this name with other source.`
        : !inSystem
          ? `${label} is in git, but the system does not have it.`
          : `${label} is active in the system in another version than the one in git the branch started from: it was changed in the system directly, or by another change.`;
    differences.push({ type: object.type, name: object.name, finding, parts });
  }
  return { compared, differences, takenOver, notCompared, failed };
}
