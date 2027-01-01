/**
 * What changed between two revisions of a repository, as a deployment has to carry it out
 * (requirements DEP-04, DEP-21).
 *
 * The unit is the object, not the file: an object changed when any of its files changed. Only
 * changed objects are written, and only deleted objects are deleted; an object the revision did
 * not touch is never part of the change. A rename is a deletion and a creation.
 */
import type { Repository, RepositoryObject } from './repository.ts';

export type ChangeKind = 'create' | 'change' | 'delete';

export interface ObjectChange {
  readonly kind: ChangeKind;
  readonly type: string;
  readonly name: string;
  /** The object as the head revision has it; for a deletion as the base had it. */
  readonly object: RepositoryObject;
  /** For a change: the object as the base revision has it. */
  readonly previous?: RepositoryObject;
  /** For a change that moved the object: the package it was in. */
  readonly movedFrom?: string;
}

export interface ChangeSet {
  /** Creations and changes in the order they are written: what others use first. */
  readonly writes: readonly ObjectChange[];
  /** Deletions in the order they are carried out: what uses others first. */
  readonly deletions: readonly ObjectChange[];
  /** Changed objects of types the deployment cannot write (DEP-04). */
  readonly unsupported: readonly ObjectChange[];
}

/**
 * The order in which types are written. Objects are activated together after writing, so the
 * order serves creation: a package before its objects, a domain before its data elements, a
 * table before the views on it, a behaviour definition before its behaviour pool.
 */
export const WRITE_ORDER: readonly string[] = [
  'DEVC',
  'DOMA',
  'DTEL',
  'DRTY',
  'TABL',
  'TTYP',
  'ENQU',
  'MSAG',
  'APLO',
  'DESD',
  'RONT',
  'NONT',
  'INTF',
  'DSFD',
  'DDLS',
  'DCLS',
  'DDLX',
  'DTSC',
  'DTDC',
  'BDEF',
  'PROG',
  'FUGR',
  'CLAS',
  'ENHO',
  'COTA',
  'SAJC',
  'SAJT',
  'SRVD',
  'SRVB',
  'EVTB',
  'SMBC',
  'UIAD',
  // The documentation of an object needs the object, and goes before it.
  'SKTD',
];

const rank = (type: string) => {
  const index = WRITE_ORDER.indexOf(type);
  return index < 0 ? WRITE_ORDER.length : index;
};

const key = (object: RepositoryObject) => `${object.type}:${object.name}`;

export function changesBetween(base: Repository, head: Repository): ChangeSet {
  const before = new Map(base.objects.map((object) => [key(object), object]));
  const after = new Map(head.objects.map((object) => [key(object), object]));
  const changes: ObjectChange[] = [];

  for (const [id, object] of after) {
    const previous = before.get(id);
    if (!previous) {
      changes.push({ kind: 'create', type: object.type, name: object.name, object });
    } else if (previous.fingerprint !== object.fingerprint || previous.package !== object.package) {
      changes.push({
        kind: 'change',
        type: object.type,
        name: object.name,
        object,
        previous,
        ...(previous.package === object.package ? {} : { movedFrom: previous.package }),
      });
    }
  }
  for (const [id, object] of before) {
    if (!after.has(id)) {
      changes.push({ kind: 'delete', type: object.type, name: object.name, object });
    }
  }

  // A package is created below its parent, so the parent comes first whatever the names are:
  // with the folder logic FULL a package can sort before the one it is in.
  const depth = (change: ObjectChange) =>
    change.type !== 'DEVC' || change.object.folder === ''
      ? 0
      : change.object.folder.split('/').length;
  const byOrder = (a: ObjectChange, b: ObjectChange) =>
    rank(a.type) - rank(b.type) || depth(a) - depth(b) || a.name.localeCompare(b.name);
  const unsupported = changes.filter((change) => !change.object.supported).sort(byOrder);
  const supported = changes.filter((change) => change.object.supported);
  return {
    writes: supported.filter((change) => change.kind !== 'delete').sort(byOrder),
    deletions: supported.filter((change) => change.kind === 'delete').sort((a, b) => byOrder(b, a)),
    unsupported,
  };
}
