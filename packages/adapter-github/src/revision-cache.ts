/**
 * The files of revisions that were read, kept for a while.
 *
 * A commit never changes, so its files are read from GitHub once and not once for every step
 * and page that needs them: a review, a check and a deployment each read the whole revision,
 * some of them twice. Only what is named by a full commit id is kept; a branch moves.
 *
 * What is kept is bounded: by the text it holds, by how many revisions, and by how long a
 * revision goes unused. Two readers that ask for the same revision at the same moment share
 * one download.
 */
import type { ArchiveFiles } from './archive.ts';

export interface RevisionCacheLimits {
  /** The text all kept revisions hold together, in characters. */
  readonly characters: number;
  /** How many revisions are kept. */
  readonly revisions: number;
  /** A revision nobody asked for in this time is dropped, in milliseconds. */
  readonly idleMs: number;
}

export const DEFAULT_CACHE_LIMITS: RevisionCacheLimits = {
  characters: 48 * 1024 * 1024,
  revisions: 8,
  idleMs: 10 * 60_000,
};

interface Kept {
  readonly revision: ArchiveFiles;
  readonly characters: number;
  timer: NodeJS.Timeout;
}

const IMMUTABLE = /^[0-9a-f]{40}$/;

export class RevisionCache {
  private readonly limits: RevisionCacheLimits;
  /** In the order of their last use, the oldest first. */
  private readonly kept = new Map<string, Kept>();
  private readonly onTheWay = new Map<string, Promise<ArchiveFiles>>();
  private characters = 0;

  constructor(limits: RevisionCacheLimits = DEFAULT_CACHE_LIMITS) {
    this.limits = limits;
  }

  private drop(commit: string): void {
    const entry = this.kept.get(commit);
    if (!entry) return;
    clearTimeout(entry.timer);
    this.kept.delete(commit);
    this.characters -= entry.characters;
  }

  private idle(commit: string): NodeJS.Timeout {
    const timer = setTimeout(() => this.drop(commit), this.limits.idleMs);
    // Nothing waits for this timer: a process may end with revisions kept.
    timer.unref();
    return timer;
  }

  private keep(commit: string, revision: ArchiveFiles): void {
    let characters = 0;
    for (const [path, content] of revision.files) characters += path.length + content.length;
    // One revision that takes most of the room would push out all others for one reader.
    if (characters > this.limits.characters / 2) return;
    this.drop(commit);
    this.kept.set(commit, { revision, characters, timer: this.idle(commit) });
    this.characters += characters;
    for (const oldest of this.kept.keys()) {
      if (this.characters <= this.limits.characters && this.kept.size <= this.limits.revisions) {
        break;
      }
      this.drop(oldest);
    }
  }

  /**
   * The files of a revision: kept ones, or read now.
   *
   * @param read Reads the revision from GitHub. A reading that fails is not kept.
   */
  async get(commit: string, read: () => Promise<ArchiveFiles>): Promise<ArchiveFiles> {
    if (!IMMUTABLE.test(commit)) return read();
    const known = this.kept.get(commit);
    if (known) {
      // Used now: to the end of the order, with its time starting anew.
      clearTimeout(known.timer);
      this.kept.delete(commit);
      this.kept.set(commit, { ...known, timer: this.idle(commit) });
      return known.revision;
    }
    const coming = this.onTheWay.get(commit);
    if (coming) return coming;
    const reading = read().then(
      (revision) => {
        this.onTheWay.delete(commit);
        this.keep(commit, revision);
        return revision;
      },
      (error) => {
        this.onTheWay.delete(commit);
        throw error;
      },
    );
    this.onTheWay.set(commit, reading);
    return reading;
  }

  /** The files of a revision when they are kept, without reading anything. */
  peek(commit: string): ArchiveFiles | undefined {
    return this.kept.get(commit)?.revision;
  }

  /** How many revisions are kept, for tests. */
  get size(): number {
    return this.kept.size;
  }
}

/**
 * Single files of commits that were read, kept by commit and path. A page that shows a change
 * reads each of its files before and after; a second visit, or a second reader, finds them
 * here. Bounded by the text and by the number of files; a file that is not there is kept as
 * that. Two readers of the same file at the same moment share one call.
 */
export class FileCache {
  private readonly kept = new Map<string, string | null>();
  private readonly onTheWay = new Map<string, Promise<string | null>>();
  private characters = 0;
  private readonly limits: { readonly characters: number; readonly files: number };

  constructor(limits = { characters: 16 * 1024 * 1024, files: 2000 }) {
    this.limits = limits;
  }

  async get(
    commit: string,
    path: string,
    read: () => Promise<string | null>,
  ): Promise<string | null> {
    if (!IMMUTABLE.test(commit)) return read();
    const key = `${commit}:${path}`;
    const known = this.kept.get(key);
    if (known !== undefined) {
      this.kept.delete(key);
      this.kept.set(key, known);
      return known;
    }
    const coming = this.onTheWay.get(key);
    if (coming) return coming;
    const reading = read().then(
      (content) => {
        this.onTheWay.delete(key);
        const size = key.length + (content?.length ?? 0);
        if (size <= this.limits.characters / 4) {
          this.kept.set(key, content);
          this.characters += size;
          for (const [oldest, text] of this.kept) {
            if (this.characters <= this.limits.characters && this.kept.size <= this.limits.files) {
              break;
            }
            this.kept.delete(oldest);
            this.characters -= oldest.length + (text?.length ?? 0);
          }
        }
        return content;
      },
      (error) => {
        this.onTheWay.delete(key);
        throw error;
      },
    );
    this.onTheWay.set(key, reading);
    return reading;
  }
}
