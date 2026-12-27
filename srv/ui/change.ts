/**
 * The change of a run as the diff view shows it (requirements UI-10, UI-12, D37): the files of
 * its pull request at the commit the checks judged, each before and after, and what the checks
 * and the AI review found, at their lines.
 *
 * The content comes from the git provider at the moment of asking; ECF keeps no copy of code.
 */
import {
  type CodeFinding,
  type Finding,
  type GitProviderPort,
  NOT_REVIEWED_BY_AI,
  type Severity,
} from '@ecf/core';
import cds from '@sap/cds';
import { reviewByPersonOf } from '../agents/review-by-person.ts';

const LINKS = 'ecf.RunPullRequests';
const PAST = 'ecf.RunPullRequestsPast';
const ARTIFACTS = 'ecf.Artifacts';

/** More files than this are listed, and only these are shown with their content. */
const MAX_FILES = 80;
/** A file larger than this is listed without its content. */
const MAX_FILE_CHARS = 400_000;
/**
 * From this many files on, both revisions are read as a whole: two calls, which the provider's
 * adapter keeps by commit, where reading file by file would take two calls for every file.
 */
const WHOLE_FROM = 9;
/** How many files are asked of the git provider at the same time, where they are read one by one. */
const FILES_AT_ONCE = 6;
const COMMIT_ID = /^[0-9a-f]{40}$/;
const LOG = cds.log('ecf');

/** The git provider did not give what was asked of it. */
class NotRead extends Error {}

/** Asks the git provider, and marks a failure as one of the provider. */
async function asked<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    throw new NotRead(error instanceof Error ? error.message : String(error), { cause: error });
  }
}

/** Carries work out for every item, a few at a time, and returns the results in order. */
async function inTurns<T, R>(
  items: readonly T[],
  atOnce: number,
  work: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    for (;;) {
      const index = next;
      next += 1;
      if (index >= items.length) return;
      results[index] = await work(items[index] as T, index);
    }
  };
  await Promise.all(Array.from({ length: Math.min(atOnce, items.length) }, worker));
  return results;
}

/** A finding at a place in the change, whatever found it. */
export interface ChangeFinding {
  readonly source: 'offline-check' | 'code-review' | 'system-check';
  readonly severity: Severity;
  readonly check: string;
  readonly rule: string | null;
  readonly path: string | null;
  readonly line: number | null;
  readonly message: string;
  /** Whether it is about the commit shown, or about an earlier one. */
  readonly current: boolean;
}

export interface ChangeFile {
  readonly path: string;
  readonly change: 'added' | 'modified' | 'removed' | 'renamed';
  readonly previousPath: string | null;
  /** The text before and after; nothing where the file is not there, is no text or is too large. */
  readonly before: string | null;
  readonly after: string | null;
  readonly note: string | null;
}

export interface RunChange {
  readonly repository: string;
  readonly pullRequest: number;
  readonly url: string;
  readonly branch: string;
  /** The commit shown, and the commit it is compared with. */
  readonly commit: string;
  readonly base: string;
  readonly files: readonly ChangeFile[];
  readonly findings: readonly ChangeFinding[];
  /** What the reader should know: files left out, findings of another commit. */
  readonly notes: readonly string[];
}

interface Link {
  repository: string;
  number: number;
  url: string;
  branch: string;
  commit: string;
  base: string | null;
}

/** The pull request the run has now, or the last one it had. */
async function linkOf(run: string): Promise<Link | undefined> {
  const { SELECT } = cds.ql;
  const now = (await SELECT.one
    .from(LINKS)
    .columns('repository', 'number', 'url', 'branch', 'headCommit', 'reviewedCommit', 'baseCommit')
    .where({ run_ID: run })) as
    | {
        repository: string;
        number: number;
        url: string;
        branch: string;
        headCommit: string;
        reviewedCommit: string | null;
        baseCommit: string | null;
      }
    | undefined;
  if (now) {
    return {
      repository: now.repository,
      number: now.number,
      url: now.url,
      branch: now.branch,
      commit: now.reviewedCommit ?? now.headCommit,
      base: now.baseCommit,
    };
  }
  const [last] = (await SELECT.from(PAST)
    .columns('repository', 'number', 'url', 'branch', 'commit', 'baseCommit')
    .where({ run_ID: run })
    .orderBy('retiredAt desc')
    .limit(1)) as {
    repository: string;
    number: number;
    url: string;
    branch: string;
    commit: string;
    baseCommit: string | null;
  }[];
  return last && { ...last, base: last.baseCommit };
}

/** What the latest record of each kind found, in one form. */
async function findingsOf(
  run: string,
  commit: string,
): Promise<{ findings: ChangeFinding[]; notes: string[] }> {
  const { SELECT } = cds.ql;
  const rows = (await SELECT.from(ARTIFACTS)
    .columns('kind', 'content', 'createdAt')
    .where({ run_ID: run, kind: { in: ['offline-check', 'code-review', 'system-check'] } })
    .orderBy('createdAt desc')) as { kind: ChangeFinding['source']; content: string }[];
  const findings: ChangeFinding[] = [];
  const notes: string[] = [];
  // A person in place of the AI review of the commit shown: said before what else was found.
  const byPerson = await reviewByPersonOf(run, ['code-review']);
  if (byPerson?.commit === commit) {
    notes.push(
      `The commit shown was ${NOT_REVIEWED_BY_AI}: the AI model declined the review, and ${byPerson.by} reviewed in its place.`,
    );
  }
  const seen = new Set<string>();
  for (const row of rows) {
    // Per kind, the record about the commit shown; without one, the latest.
    let record: { commit?: string; findings?: Finding[]; review?: { findings?: CodeFinding[] } };
    try {
      record = JSON.parse(row.content) as typeof record;
    } catch {
      continue;
    }
    if (seen.has(row.kind)) continue;
    const current = record.commit === commit;
    if (
      !current &&
      rows.some(
        (other) => other.kind === row.kind && other !== row && sameCommit(other.content, commit),
      )
    ) {
      continue;
    }
    seen.add(row.kind);
    if (!current && record.commit) {
      notes.push(
        `The findings of the ${NAMES[row.kind]} are about the commit ${record.commit.slice(0, 10)}, not about the one shown.`,
      );
    }
    if (row.kind === 'code-review') {
      for (const finding of record.review?.findings ?? []) {
        findings.push({
          source: row.kind,
          severity: finding.severity,
          check: NAMES[row.kind],
          rule: finding.topic,
          path: finding.path,
          line: finding.line,
          message: [
            finding.title,
            finding.detail,
            finding.suggestion && `Suggested: ${finding.suggestion}`,
          ]
            .filter(Boolean)
            .join('\n'),
          current,
        });
      }
    } else {
      for (const finding of record.findings ?? []) {
        findings.push({
          source: row.kind,
          severity: finding.severity,
          check: finding.check,
          rule: finding.rule ?? null,
          path: finding.path,
          line: finding.line,
          message: finding.message,
          current,
        });
      }
    }
  }
  return { findings, notes };
}

const NAMES: Readonly<Record<ChangeFinding['source'], string>> = {
  'offline-check': 'offline check',
  'code-review': 'AI code review',
  'system-check': 'system check',
};

function sameCommit(content: string, commit: string): boolean {
  try {
    return (JSON.parse(content) as { commit?: string }).commit === commit;
  } catch {
    return false;
  }
}

/**
 * Reads the change of a run.
 *
 * @returns The change, or why there is none to show.
 */
export async function changeOfRun(
  provider: GitProviderPort | undefined,
  run: string,
): Promise<RunChange | { none: string }> {
  try {
    return await readChange(provider, run);
  } catch (error) {
    if (!(error instanceof NotRead)) throw error;
    // Said as what it is: the page shows the sentence, not a failure of ECF.
    LOG.warn('the change of a run could not be read from the git provider', {
      run,
      reason: error.message,
    });
    return {
      none: 'The git provider could not be asked for the change now. Try again in a moment.',
    };
  }
}

async function readChange(
  provider: GitProviderPort | undefined,
  run: string,
): Promise<RunChange | { none: string }> {
  const link = await linkOf(run);
  if (!link) return { none: 'The run has no pull request.' };
  if (!provider) return { none: 'No git provider is configured for this installation.' };
  const repository = provider.repository(link.repository);
  const notes: string[] = [];
  let base = link.base;
  if (base === null) {
    // A run from before ECF noted the base: the target of the pull request as it is now.
    const pull = await asked(() => repository.pullRequest(link.number));
    if (!pull) return { none: `${link.repository} no longer has the pull request ${link.number}.` };
    base = pull.base.branch;
  }
  const start = base;
  const comparison = await asked(() => repository.compare(start, link.commit));
  const from = comparison.mergeBase ?? base;
  if (!comparison.complete) {
    notes.push('The git provider did not list all files of the change.');
  }
  if (comparison.files.length > MAX_FILES) {
    notes.push(
      `The change has ${comparison.files.length} files; the first ${MAX_FILES} are shown with their content.`,
    );
  }
  // Many files: both revisions as a whole. Few: file by file, some at a time. Many calls at
  // once bring the provider's limit down on the whole installation.
  const shown = Math.min(comparison.files.length, MAX_FILES);
  const whole =
    shown >= WHOLE_FROM && COMMIT_ID.test(from) && COMMIT_ID.test(link.commit)
      ? await asked(() => Promise.all([repository.files(from), repository.files(link.commit)]))
      : undefined;
  const read = async (revision: 0 | 1, commit: string, path: string): Promise<string | null> => {
    const known = whole?.[revision].files.get(path);
    // What the whole revision left out, as too large or no text, is not asked for again.
    if (whole !== undefined) return known ?? null;
    return asked(() => repository.file(commit, path));
  };
  const files = await inTurns(
    comparison.files,
    FILES_AT_ONCE,
    async (file, index): Promise<ChangeFile> => {
      const entry = {
        path: file.path,
        change: file.change,
        previousPath: file.previousPath ?? null,
      };
      if (index >= MAX_FILES) return { ...entry, before: null, after: null, note: 'Not loaded.' };
      const [before, after] = await Promise.all([
        file.change === 'added' ? null : read(0, from, file.previousPath ?? file.path),
        file.change === 'removed' ? null : read(1, link.commit, file.path),
      ]);
      const large = [before, after].some((text) => (text?.length ?? 0) > MAX_FILE_CHARS);
      const missing =
        (file.change !== 'added' && before === null) ||
        (file.change !== 'removed' && after === null);
      return {
        ...entry,
        before: large ? null : before,
        after: large ? null : after,
        note: large
          ? 'The file is too large to show.'
          : missing
            ? 'The file is no text, or the git provider did not return it.'
            : null,
      };
    },
  );
  const found = await findingsOf(run, link.commit);
  return {
    repository: link.repository,
    pullRequest: link.number,
    url: link.url,
    branch: link.branch,
    commit: link.commit,
    base: from,
    files,
    findings: found.findings,
    notes: [...notes, ...found.notes],
  };
}
