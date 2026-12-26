import { describe, expect, it, vi } from 'vitest';
import type { ArchiveFiles } from '../src/archive.ts';
import { RevisionCache } from '../src/revision-cache.ts';

const commit = (letter: string) => letter.repeat(40);
const revision = (characters: number): ArchiveFiles => ({
  files: new Map([['f', 'x'.repeat(characters - 1)]]),
  skipped: [],
});

/** A cache with room for 100 characters and three revisions, and readers that are counted. */
function cache(idleMs = 60_000) {
  const read: string[] = [];
  const kept = new RevisionCache({ characters: 100, revisions: 3, idleMs });
  const get = (name: string, characters = 10) =>
    kept.get(name, async () => {
      read.push(name);
      return revision(characters);
    });
  return { kept, read, get };
}

describe('the revisions that were read lately', () => {
  it('are kept by their commit, and what is named by a branch is read each time', async () => {
    const { read, get } = cache();
    await get(commit('a'));
    await get(commit('a'));
    await get('main');
    await get('main');
    // Not a full commit id: it may name something else tomorrow.
    await get('abc1234');
    await get('abc1234');
    expect(read).toEqual([commit('a'), 'main', 'main', 'abc1234', 'abc1234']);
  });

  it('make room by dropping the one that was used longest ago', async () => {
    const { kept, read, get } = cache();
    for (const letter of ['a', 'b', 'c']) await get(commit(letter));
    // The first is used again, so the second is the oldest when a fourth comes.
    await get(commit('a'));
    await get(commit('d'));
    expect(kept.size).toBe(3);
    await get(commit('a'));
    await get(commit('b'));
    expect(read).toEqual(['a', 'b', 'c', 'd', 'b'].map(commit));
  });

  it('hold no more text than their room, and do not keep one that would take most of it', async () => {
    const { kept, read, get } = cache();
    await get(commit('a'), 40);
    await get(commit('b'), 40);
    await get(commit('c'), 40);
    // 120 characters do not fit into 100: the oldest went.
    expect(kept.size).toBe(2);
    await get(commit('e'), 60);
    await get(commit('e'), 60);
    expect(read.filter((name) => name === commit('e'))).toHaveLength(2);
    expect(kept.size).toBe(2);
  });

  it('drop a revision nobody asked for in a while, counted from its last use', async () => {
    // The clock of the test: no machine is too slow or too fast for it.
    vi.useFakeTimers();
    try {
      const { kept, read, get } = cache(1000);
      await get(commit('a'));
      await get(commit('b'));
      vi.advanceTimersByTime(600);
      // Used again: its while starts anew.
      await get(commit('a'));
      vi.advanceTimersByTime(600);
      expect(kept.size).toBe(1);
      await get(commit('a'));
      expect(read).toEqual([commit('a'), commit('b')]);
      vi.advanceTimersByTime(999);
      expect(kept.size).toBe(1);
      vi.advanceTimersByTime(1);
      expect(kept.size).toBe(0);
      await get(commit('a'));
      expect(read).toEqual([commit('a'), commit('b'), commit('a')]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('read a revision once for all who ask while it is read, and keep none whose reading failed', async () => {
    const kept = new RevisionCache({ characters: 100, revisions: 3, idleMs: 60_000 });
    let reads = 0;
    let fail = true;
    const read = async () => {
      reads += 1;
      await Promise.resolve();
      if (fail) throw new Error('GitHub answered 503');
      return revision(10);
    };
    const both = await Promise.allSettled([
      kept.get(commit('a'), read),
      kept.get(commit('a'), read),
    ]);
    expect(both.map((each) => each.status)).toEqual(['rejected', 'rejected']);
    expect(reads).toBe(1);
    expect(kept.size).toBe(0);
    // The next one who asks reads again, and that is kept.
    fail = false;
    const [first, second] = await Promise.all([
      kept.get(commit('a'), read),
      kept.get(commit('a'), read),
    ]);
    expect(first).toBe(second);
    expect(reads).toBe(2);
    await kept.get(commit('a'), read);
    expect(reads).toBe(2);
  });
});
