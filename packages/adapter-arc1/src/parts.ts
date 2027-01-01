/**
 * How the source of a part of an object is asked for, and the form it is compared in. Used by the
 * reading side and by the deployment alike, so that both see the same.
 */
import { moduleInOneForm } from '@ecf/abapgit';

/**
 * Definitions ARC-1 reads and writes as objects of their own kind and not as source: it gives
 * them with their properties, and neither the form for editing nor a hash.
 */
export const DEFINITION_TYPES: ReadonlySet<string> = new Set(['DRTY', 'DSFD', 'DTSC', 'DTDC']);

/** What names a part of an object to ARC-1, beside the action. */
export function partArguments(type: string, name: string, part: string): Record<string, unknown> {
  if (type === 'FUGR') {
    const [kind, named] = part.split(' ');
    return { type: kind === 'module' ? 'FUNC' : 'INCL', name: named ?? name, group: name };
  }
  return { type, name, ...(type === 'CLAS' && part !== 'main' ? { include: part } : {}) };
}

/** The source as it is compared: of a module in one form, whatever the system keeps around it. */
export const comparable = (type: string, part: string, source: string): string =>
  type === 'FUGR' && part.startsWith('module ') ? moduleInOneForm(source) : source;
