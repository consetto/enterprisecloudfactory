/**
 * The rules a change of an agent passes before ECF commits it (requirements GOV-09, DEP-21;
 * architecture, section 7.4).
 *
 * The agent returns files; ECF commits them, or none of them. A change that breaks a rule is
 * refused as a whole and never applied in part. The rules do not depend on what the agent says
 * about its change: they look at the paths and the content.
 */
import type { FileChange } from './port.ts';

/**
 * Files that govern how changes are built, checked and judged. An agent never changes them: a
 * change to one of these needs its own pull request by a person.
 */
const GOVERNING_FOLDERS = [
  '.github/',
  '.gitlab/',
  '.ecf/',
  '.claude/',
  '.git/',
  '.husky/',
  '.devcontainer/',
] as const;
const GOVERNING_FILES = [
  '.gitlab-ci.yml',
  'azure-pipelines.yml',
  'Jenkinsfile',
  '.abapgit.xml',
  '.gitattributes',
  '.gitmodules',
  '.mcp.json',
  'CLAUDE.md',
  'AGENTS.md',
  'CODEOWNERS',
] as const;
/**
 * By name, wherever they lie: instructions for agents, the configuration of checks, and what git
 * and the git provider read in every folder. A `.gitattributes` in a folder can mark its files
 * as generated, and the provider then hides their change from the person who reviews.
 */
const GOVERNING_NAMES = [
  /^claude\.md$/i,
  /^agents\.md$/i,
  /^abaplint\.jsonc?$/i,
  /^\.mcp\.json$/i,
  /^\.gitattributes$/i,
  /^\.gitmodules$/i,
  /^codeowners$/i,
  /^\.pre-commit-config\.ya?ml$/i,
];

export interface ChangeLimits {
  /** How many files a change may touch. */
  readonly files: number;
  /** How many bytes the new contents may hold together. */
  readonly bytes: number;
}

export const DEFAULT_CHANGE_LIMITS: ChangeLimits = { files: 100, bytes: 1024 * 1024 };

export interface ChangeToJudge {
  readonly changes: readonly FileChange[];
  /** Changed files that are no text. */
  readonly binary: readonly string[];
  /**
   * The folders the change may touch, each written like `src/`: what the manifest of the
   * repository maps to the system. None when the whole repository holds development objects,
   * as with a starting folder `/`: then every file may be touched that governs nothing.
   */
  readonly folders: readonly string[];
  /**
   * For a step that writes one artifact, such as a design: the files the change may touch, and
   * no other. The folders then do not count.
   */
  readonly only?: readonly string[];
  readonly limits?: ChangeLimits;
}

/** Whether a path is written as git writes paths, and stays inside the repository. */
function isPlainPath(path: string): boolean {
  if (path === '' || path.startsWith('/') || path.endsWith('/') || path.includes('\\'))
    return false;
  // Control characters, and what a path of a repository never needs.
  if ([...path].some((character) => character.charCodeAt(0) < 32)) return false;
  return path.split('/').every((part) => part !== '' && part !== '.' && part !== '..');
}

/** Whether a path names a file that governs the process. Compared without regard to case. */
export function isGoverningPath(path: string): boolean {
  const lower = path.toLowerCase();
  const name = lower.slice(lower.lastIndexOf('/') + 1);
  return (
    GOVERNING_FOLDERS.some((folder) => lower.startsWith(folder) || lower.includes(`/${folder}`)) ||
    GOVERNING_FILES.some((file) => lower === file.toLowerCase()) ||
    GOVERNING_NAMES.some((pattern) => pattern.test(name))
  );
}

const some = (paths: readonly string[]): string =>
  paths.length <= 5
    ? paths.join(', ')
    : `${paths.slice(0, 5).join(', ')} and ${paths.length - 5} more`;

/**
 * @returns Why the change is refused, one sentence per broken rule. Empty when it may be
 *   committed.
 */
export function judgeChange(input: ChangeToJudge): string[] {
  const limits = input.limits ?? DEFAULT_CHANGE_LIMITS;
  const problems: string[] = [];
  if (input.changes.length === 0 && input.binary.length === 0) {
    return ['The change is empty: the agent changed no file.'];
  }
  // Before anything is compared: a change of very many files is refused for its number alone.
  if (input.changes.length > limits.files * 10) {
    return [`The change touches ${input.changes.length} files; ${limits.files} are the limit.`];
  }
  const paths = input.changes.map((change) => change.path);
  if (input.binary.length > 0) {
    problems.push(
      `The change holds files that are no text, which ECF does not commit: ${some(input.binary)}.`,
    );
  }
  const odd = paths.filter((path) => !isPlainPath(path));
  if (odd.length > 0) {
    problems.push(`The change names paths that are no paths of a repository: ${some(odd)}.`);
  }
  // Without regard to case: on many machines two such paths are one file.
  const seen = new Set<string>();
  const twice = paths.filter((path) => {
    const lower = path.toLowerCase();
    if (seen.has(lower)) return true;
    seen.add(lower);
    return false;
  });
  if (twice.length > 0) problems.push(`The change names files twice: ${some(twice)}.`);

  const plain = paths.filter(isPlainPath);
  const governing = plain.filter(isGoverningPath);
  if (governing.length > 0) {
    problems.push(
      `The change touches files that govern the process, which only a person changes, in a pull request of their own: ${some(governing)}.`,
    );
  }
  const folders = input.folders.map((folder) => (folder.endsWith('/') ? folder : `${folder}/`));
  const only = input.only;
  const everywhere = folders.length === 0;
  const outside = plain.filter(
    (path) =>
      !isGoverningPath(path) &&
      (only
        ? !only.includes(path)
        : !everywhere && !folders.some((folder) => path.startsWith(folder))),
  );
  if (outside.length > 0) {
    problems.push(
      only
        ? `The change touches other files than the step writes (${only.join(', ')}): ${some(outside)}.`
        : `The change touches files outside the folders of the repository that hold development objects (${folders.join(', ')}): ${some(outside)}.`,
    );
  }
  if (input.changes.length > limits.files) {
    problems.push(
      `The change touches ${input.changes.length} files; ${limits.files} are the limit.`,
    );
  }
  const bytes = input.changes.reduce(
    (sum, change) => sum + new TextEncoder().encode(change.content ?? '').length,
    0,
  );
  if (bytes > limits.bytes) {
    problems.push(`The change holds ${bytes} bytes; ${limits.bytes} are the limit.`);
  }
  return problems;
}
