/**
 * A change as a reviewer is handed it (requirements COD-04, D48; architecture AD-19): what a
 * branch changed against the commit it left its target at, file by file, and for an ABAP
 * repository object by object.
 *
 * A changed file is shown as its difference with line numbers of the new revision; a new file is
 * shown whole. While the whole change is small, changed files are shown whole as well. Nothing of
 * this is trusted: it is material, written by whoever wrote the change.
 */
import {
  changesBetween,
  type Repository,
  type RepositoryObject,
  readRepository,
  SETTINGS_FILE,
} from '@ecf/abapgit';
import {
  type Comparison,
  diffLines,
  diffSize,
  linesOf,
  numbered,
  type RevisionFiles,
  renderDiff,
  type TaskSection,
} from '@ecf/core';

/** Changed files are also shown whole while all of them together are no longer than this. */
export const SMALL_CHANGE_CHARACTERS = 60_000;
/** What the change may take in all. Files beyond it are named, and the agent reads them itself. */
export const MAX_CHANGE_CHARACTERS = 300_000;

/**
 * The package of the starting folder, which only the manifest knows. A review does not need it:
 * it stands for the same package in both revisions.
 */
const ANY_PACKAGE = '$ROOT';

export interface ChangedObject {
  readonly type: string;
  readonly name: string;
  readonly kind: 'create' | 'change' | 'delete';
  /** The object as the branch started from it, and as the reviewed commit has it. */
  readonly base: RepositoryObject | undefined;
  readonly head: RepositoryObject | undefined;
}

export interface AssembledChange {
  /** What the agent reads of the change. All of it is material. */
  readonly sections: readonly TaskSection[];
  /** The ABAP objects the change touches; none for a repository that is not in abapGit format. */
  readonly objects: readonly ChangedObject[];
  /** Parts of the change that could not be handed over at all, in words for people. */
  readonly notRead: readonly string[];
  /** How many files changed. */
  readonly files: number;
}

const filesOf = (object: RepositoryObject | undefined): string[] =>
  object
    ? [...(object.xml ? [object.xml.path] : []), ...object.sources.map((part) => part.path)]
    : [];

/** The ABAP objects of a revision, by `TYPE:NAME`; none for files that are not in abapGit format. */
export function objectsOf(files: ReadonlyMap<string, string>): Map<string, RepositoryObject> {
  if (!files.has(SETTINGS_FILE)) return new Map();
  return new Map(
    readRepository(files, { rootPackage: ANY_PACKAGE }).objects.map((object) => [
      `${object.type}:${object.name}`,
      object,
    ]),
  );
}

function abapObjects(base: RevisionFiles, head: RevisionFiles): ChangedObject[] {
  if (!head.files.has(SETTINGS_FILE) && !base.files.has(SETTINGS_FILE)) return [];
  const read = (files: ReadonlyMap<string, string>): Repository =>
    readRepository(files, { rootPackage: ANY_PACKAGE });
  const before = read(base.files);
  const after = read(head.files);
  const key = (object: RepositoryObject) => `${object.type}:${object.name}`;
  const baseObjects = new Map(before.objects.map((object) => [key(object), object]));
  const headObjects = new Map(after.objects.map((object) => [key(object), object]));
  const changes = changesBetween(before, after);
  return [...changes.writes, ...changes.unsupported, ...changes.deletions]
    .filter((change) => change.type !== 'DEVC')
    .map((change) => ({
      type: change.type,
      name: change.name,
      kind: change.kind,
      base: baseObjects.get(`${change.type}:${change.name}`),
      head: headObjects.get(`${change.type}:${change.name}`),
    }));
}

/**
 * @param comparison The reviewed commit against the commit the branch left its target at.
 * @param base The files of that commit.
 * @param head The files of the reviewed commit.
 */
export function assembleChange(
  comparison: Comparison,
  base: RevisionFiles,
  head: RevisionFiles,
): AssembledChange {
  const notRead: string[] = [];
  if (!comparison.complete) {
    notRead.push('some changed files: the git provider did not return the whole list of them');
  }
  const skipped = new Map(head.skipped.map((file) => [file.path, file.reason]));
  const objects = abapObjects(base, head);
  const objectOf = new Map<string, ChangedObject>();
  for (const object of objects) {
    for (const path of [...filesOf(object.base), ...filesOf(object.head)]) {
      objectOf.set(path, object);
    }
  }

  const changed = [...comparison.files].sort((a, b) => a.path.localeCompare(b.path));
  const wholeSize = changed.reduce(
    (sum, file) => sum + (file.change === 'removed' ? 0 : (head.files.get(file.path)?.length ?? 0)),
    0,
  );
  const showWhole = wholeSize <= SMALL_CHANGE_CHARACTERS;

  const overview: string[] = [];
  const sections: TaskSection[] = [];
  const left: string[] = [];
  let used = 0;

  for (const file of changed) {
    const object = objectOf.get(file.path);
    const belongs = object ? ` (${object.type} ${object.name})` : '';
    const before = base.files.get(file.previousPath ?? file.path);
    const after = head.files.get(file.path);
    const renamed = file.previousPath ? `, before: ${file.previousPath}` : '';

    if (file.change === 'removed') {
      overview.push(`- removed: ${file.path}${belongs}`);
      continue;
    }
    if (after === undefined) {
      const reason = skipped.get(file.path) ?? 'it is not among the text files of the revision';
      notRead.push(`${file.path}: ${reason}`);
      overview.push(`- ${file.change}: ${file.path}${belongs}, not shown: ${reason}`);
      continue;
    }

    const lines = linesOf(after);
    let text: string;
    let size: string;
    if (before === undefined) {
      text = `The file is new. All of it, with line numbers:\n\n${numbered(lines)}`;
      size = `${lines.length} lines, new`;
    } else {
      const difference = diffLines(before, after);
      const { added, removed } = diffSize(difference);
      size = `+${added} -${removed}`;
      if (added === 0 && removed === 0) {
        text = 'The text of the file did not change.';
      } else {
        text = `What changed. Each line starts with its number in the reviewed revision; "+" marks an added line, "-" a removed one, which has no number:\n\n${renderDiff(difference)}`;
        if (showWhole) {
          text += `\n\nThe file as the reviewed revision has it:\n\n${numbered(lines)}`;
        }
      }
    }
    overview.push(`- ${file.change}: ${file.path}${belongs}${renamed} (${size})`);
    if (used + text.length > MAX_CHANGE_CHARACTERS) {
      left.push(file.path);
      continue;
    }
    used += text.length;
    sections.push({
      title: `Changed file ${file.path}${belongs}`,
      text,
      untrusted: true,
    });
  }

  if (left.length > 0) {
    overview.push(
      '',
      `The change is too large to show at once. These ${left.length} files are not shown below; read them with repo_read:`,
      ...left.map((path) => `- ${path}`),
    );
  }
  const objectLines = objects.map(
    (object) =>
      `- ${object.kind === 'create' ? 'new' : object.kind === 'delete' ? 'deleted' : 'changed'}: ${object.type} ${object.name}`,
  );
  sections.unshift({
    title: 'The change: overview',
    text: [
      `${changed.length} files changed.`,
      ...(objectLines.length > 0 ? ['', 'ABAP objects:', ...objectLines] : []),
      '',
      'Files:',
      ...overview,
    ].join('\n'),
    untrusted: true,
  });
  return { sections, objects, notRead, files: changed.length };
}
