/**
 * What a deployment is to write and delete, worked out from the files alone (requirements
 * DEP-04, DEP-21).
 *
 * Everything that can be found wrong without asking the system is found here, before the system
 * is touched: a changed object of a type that cannot be written, metadata the translation
 * refuses, an object that moved to another package.
 */
import {
  type ChangeSet,
  dataElement,
  dataElementsOf,
  domain,
  enhancement,
  groupTexts,
  type Include,
  isInclude,
  knowledgeDocument,
  lockObject,
  messageClass,
  notWrittenOfGroup,
  notWrittenOfProgram,
  type ObjectChange,
  type Repository,
  type RepositoryObject,
  SOURCE_TYPES,
  type SourceInclude,
  STRUCTURED_TYPES,
  serviceBinding,
  sourceObject,
  structuredObject,
  type TextElements,
  tableSource,
  tableType,
  textElements,
} from '@ecf/abapgit';
import type { DeployObject, ObjectRef, TableSettings, ValueDefinition } from './port.ts';

export interface Plan {
  /** Creations and changes in the order they are written. */
  readonly writes: readonly DeployObject[];
  /** Deletions in the order they are carried out. */
  readonly deletions: readonly (ObjectRef & { readonly package: string })[];
  /** What the files hold and the deployment does not carry out, without it being an error. */
  readonly notes: readonly string[];
  /**
   * The objects that are changed or deleted, as the revisions hold them from which the change
   * started. With it, the deployment looks before it writes: an object the system holds in a
   * version that is none of these, and not the one that is to be written, was changed by
   * someone else since, and writing would lose that. Without it nothing is compared, as for
   * a sandbox that is brought back to a revision whatever it holds.
   */
  readonly earlier?: readonly DeployObject[];
  /**
   * The objects that are written, as people approved them, for a plan that writes a later
   * revision than the approved one. With it the deployment is refused where it would bring
   * anything into the system that is not part of the approved change.
   */
  readonly approved?: readonly DeployObject[];
}

export type Planned = { readonly plan: Plan } | { readonly problems: readonly string[] };

const text = (row: unknown, name: string): string => {
  const value = (row as Readonly<Record<string, unknown>> | undefined)?.[name];
  return typeof value === 'string' ? value.trim() : '';
};

const BUFFERING = new Set(['N', 'A', 'X']);

/** The technical settings as abapGit keeps them (DD09L), in the names of the port. */
function settingsOf(
  table: string,
  values: Readonly<Record<string, string>>,
  problems: string[],
): TableSettings | undefined {
  if (Object.keys(values).length === 0) return undefined;
  const buffering = values.BUFALLOW?.trim() || 'N';
  if (!BUFFERING.has(buffering)) {
    problems.push(`TABL ${table}: the buffering setting ${buffering} is not known.`);
    return undefined;
  }
  const size = Number.parseInt(values.TABKAT?.trim() || '0', 10);
  if (!Number.isInteger(size) || size < 0) {
    problems.push(`TABL ${table}: the size category ${values.TABKAT} is no number.`);
    return undefined;
  }
  return {
    dataClass: values.TABART?.trim() || 'APPL0',
    sizeCategory: size,
    logging: values.PROTOKOLL?.trim() === 'X',
    buffering: buffering as TableSettings['buffering'],
    bufferingType: values.PUFFERUNG?.trim() ?? '',
    bufferedKeyFields: Number.parseInt(values.SCHFELDANZ?.trim() || '0', 10) || 0,
  };
}

/** The text elements of an object, where it has some or had some before the change. */
function textsOf(change: ObjectChange): { readonly texts?: TextElements } {
  const { object, previous } = change;
  // An include has none of its own: its source uses those of the program it is part of.
  if (!['PROG', 'FUGR', 'CLAS'].includes(object.type) || isInclude(object)) return {};
  const textsIn = object.type === 'FUGR' ? groupTexts : textElements;
  const some = (texts: TextElements) =>
    texts.symbols.length + texts.selections.length + texts.headings.length > 0;
  const texts = textsIn(object);
  return some(texts) || (previous !== undefined && some(textsIn(previous))) ? { texts } : {};
}

/** The includes and modules a change takes out of a function group. */
function removedOf(
  change: ObjectChange,
  kept: readonly SourceInclude[],
): { readonly removed?: readonly Include[] } {
  if (change.type !== 'FUGR' || change.previous === undefined) return {};
  const before = sourceObject(change.previous);
  if ('problems' in before) return {};
  const names = new Set(kept.map((part) => part.include));
  const removed = before.value.includes
    .map((part) => part.include)
    .filter((name) => !names.has(name));
  return removed.length > 0 ? { removed } : {};
}

function translate(
  change: ObjectChange,
  head: Repository,
  problems: string[],
  notes: string[],
): DeployObject | undefined {
  const { object } = change;
  const base = { type: object.type, name: object.name, package: object.package };
  const refused = (found: readonly string[]) => {
    problems.push(...found);
    return undefined;
  };

  if (object.type === 'DEVC') {
    const slash = object.folder.lastIndexOf('/');
    const parentFolder =
      object.folder === '' ? null : slash < 0 ? '' : object.folder.slice(0, slash);
    const parent =
      parentFolder === null
        ? null
        : (head.objects.find((other) => other.type === 'DEVC' && other.folder === parentFolder)
            ?.name ?? null);
    return {
      ...base,
      description: object.description?.trim() || object.name,
      definition: { kind: 'package', parent },
    };
  }
  if (object.type === 'TABL') {
    const table = tableSource(object, dataElementsOf(head.objects));
    if ('problems' in table) return refused(table.problems);
    const description = object.description?.trim() ?? '';
    if (description === '') return refused([`TABL ${object.name} has no description.`]);
    const structure = text(object.values.DD02V, 'TABCLASS') === 'INTTAB';
    const found: string[] = [];
    const settings = structure
      ? undefined
      : settingsOf(object.name, table.technicalSettings, found);
    if (found.length > 0) return refused(found);
    return {
      ...base,
      description,
      definition: {
        kind: 'source',
        parts: [{ part: 'main', source: table.source }],
        layout: 'rewritten',
      },
      ...(structure ? { structure } : {}),
      ...(settings ? { settings } : {}),
    };
  }
  if (SOURCE_TYPES.includes(object.type)) {
    const translated = sourceObject(object);
    if ('problems' in translated) return refused(translated.problems);
    const { value } = translated;
    return {
      ...base,
      ...(isInclude(object) ? { include: true } : {}),
      ...textsOf(change),
      ...removedOf(change, value.includes),
      description: value.description,
      definition: {
        kind: 'source',
        parts: value.includes.map((include) => ({
          part: include.include,
          source: include.source,
          ...(include.module ? { module: include.module } : {}),
        })),
        layout: 'kept',
      },
    };
  }
  if (object.type === 'DTEL') {
    const translated = dataElement(object);
    if ('problems' in translated) return refused(translated.problems);
    return {
      ...base,
      description: translated.value.description,
      definition: { kind: 'dataElement', value: translated.value },
    };
  }
  if (object.type === 'DOMA') {
    const translated = domain(object);
    if ('problems' in translated) return refused(translated.problems);
    return {
      ...base,
      description: translated.value.description,
      definition: { kind: 'domain', value: translated.value },
    };
  }
  if (object.type === 'MSAG') {
    const translated = messageClass(object);
    if ('problems' in translated) return refused(translated.problems);
    if (translated.value.untranslated.length > 0) {
      notes.push(
        `MSAG ${object.name}: the texts in the languages ${translated.value.untranslated.join(', ')} are not written.`,
      );
    }
    return {
      ...base,
      description: translated.value.description,
      definition: { kind: 'messageClass', value: translated.value },
    };
  }
  if (object.type === 'SRVB') {
    const translated = serviceBinding(object);
    if ('problems' in translated) return refused(translated.problems);
    if (translated.value.published) {
      notes.push(`SRVB ${object.name}: the binding is written, the service is not published.`);
    }
    return {
      ...base,
      description: translated.value.description,
      definition: { kind: 'serviceBinding', value: translated.value },
    };
  }
  const values = valuesOf(object, notes);
  if (values === undefined) {
    return refused([`${object.type} ${object.name} is of a type that cannot be written.`]);
  }
  if ('problems' in values) return refused(values.problems);
  const { definition } = values;
  return {
    ...base,
    description:
      'description' in definition.value
        ? definition.value.description
        : `Documentation for ${object.name}`,
    definition,
  };
}

/** The objects that are written as values and need nothing but their own files. */
function valuesOf(
  object: RepositoryObject,
  notes: string[],
): { definition: ValueDefinition } | { problems: readonly string[] } | undefined {
  const as = <K extends ValueDefinition['kind']>(
    kind: K,
    translated: { value: unknown } | { problems: readonly string[] },
  ) =>
    'problems' in translated
      ? translated
      : { definition: { kind, value: translated.value } as ValueDefinition };
  if (STRUCTURED_TYPES.includes(object.type)) return as('structured', structuredObject(object));
  switch (object.type) {
    case 'TTYP':
      return as('tableType', tableType(object));
    case 'ENQU':
      return as('lockObject', lockObject(object));
    case 'ENHO':
      return as('enhancement', enhancement(object));
    case 'SKTD': {
      const translated = knowledgeDocument(object);
      if ('value' in translated && translated.value.withShortText.length > 0) {
        notes.push(
          `SKTD ${object.name}: the short texts of ${translated.value.withShortText.join(', ')} are not written.`,
        );
      }
      return as('document', translated);
    }
  }
  return undefined;
}

/**
 * One object of a revision as a deployment would write it: what the system is compared with
 * when the question is whether it holds the object as git has it.
 *
 * @param head The revision, which also tells what the object refers to.
 */
export function definitionOf(
  object: RepositoryObject,
  head: Repository,
): { readonly object: DeployObject } | { readonly problems: readonly string[] } {
  const problems: string[] = [];
  const translated = translate(
    { kind: 'change', type: object.type, name: object.name, object },
    head,
    problems,
    [],
  );
  return translated && problems.length === 0 ? { object: translated } : { problems };
}

/**
 * The plan for the changes of a revision.
 *
 * @param changes What changed between the base and the head revision.
 * @param head The head revision, which also tells what the changed objects refer to.
 * @param earlier The revisions the change started from: the base, and where the branch took
 *   in its target since, that revision as well. Given, the deployment refuses to write over a
 *   version of an object that none of them holds (see `Plan.earlier`).
 * @param approved The revision people approved, where `head` is a later one that holds the
 *   approved change together with others (see `Plan.approved`).
 */
export function planDeployment(
  changes: ChangeSet,
  head: Repository,
  earlier?: readonly Repository[],
  approved?: Repository,
): Planned {
  const problems: string[] = head.problems.map((problem) => `${problem.path}: ${problem.message}`);
  for (const change of changes.unsupported) {
    problems.push(
      `${change.type} ${change.name} was ${change.kind === 'delete' ? 'deleted' : 'changed'}, and objects of this type cannot be written.`,
    );
  }
  const notes: string[] = [];
  const writes: DeployObject[] = [];
  // The system makes the class of a communication target itself, with a key of its own in it, and
  // deletes it with the target. It refuses a target whose class is there already.
  const targets = new Set(
    [...head.objects, ...changes.deletions]
      .filter((entry) => entry.type === 'COTA')
      .map((entry) => entry.name),
  );
  const isGenerated = (entry: { type: string; name: string }) =>
    entry.type === 'CLAS' && targets.has(entry.name);
  for (const change of [...changes.writes, ...changes.deletions].filter(isGenerated)) {
    notes.push(
      `CLAS ${change.name} belongs to the communication target of the same name. The system generates it, so the class in the files is not written or deleted.`,
    );
  }
  for (const change of changes.writes) {
    if (isGenerated(change)) continue;
    if (change.movedFrom !== undefined) {
      problems.push(
        `${change.type} ${change.name} moved from the package ${change.movedFrom} to ${change.object.package}; moving an object is not built yet.`,
      );
      continue;
    }
    if (change.type === 'PROG') {
      problems.push(...notWrittenOfProgram(change.object, change.previous));
    }
    if (change.type === 'FUGR') {
      const found = notWrittenOfGroup(change.object, change.previous);
      problems.push(...found.problems);
      notes.push(...found.notes);
    }
    const object = translate(change, head, problems, notes);
    if (object) writes.push(object);
  }
  if (problems.length > 0) return { problems };
  return {
    plan: {
      writes,
      deletions: changes.deletions
        .filter((change) => !isGenerated(change))
        .map((change) => ({
          type: change.type,
          name: change.name,
          package: change.object.package,
        })),
      notes,
      ...(earlier === undefined ? {} : { earlier: earlierOf(changes, earlier) }),
      ...(approved === undefined ? {} : { approved: earlierOf(changes, [approved]) }),
    },
  };
}

/**
 * The changed and deleted objects as earlier revisions hold them. An object a revision does not
 * hold, or holds in a form that cannot be written, is left out: nothing is compared with it.
 */
function earlierOf(changes: ChangeSet, revisions: readonly Repository[]): DeployObject[] {
  const found: DeployObject[] = [];
  for (const revision of revisions) {
    const held = new Map(
      revision.objects.map((object) => [`${object.type} ${object.name}`, object]),
    );
    for (const change of [...changes.writes, ...changes.deletions]) {
      const object = held.get(`${change.type} ${change.name}`);
      if (object === undefined || object.type === 'DEVC') continue;
      const defined = definitionOf(object, revision);
      if ('object' in defined) found.push(defined.object);
    }
  }
  return found;
}
