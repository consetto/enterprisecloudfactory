import { gzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { readArchive } from '../src/archive.ts';
import { archiveOf } from './fake-github.ts';

describe('the limits of reading the archive of a revision', () => {
  it('refuses an archive that unpacks to more than the limit, however small it arrives', async () => {
    // A megabyte of one letter is a kilobyte on the way.
    const archive = archiveOf({ 'src/large.txt': 'x'.repeat(1024 * 1024) });
    expect(archive.length).toBeLessThan(10_000);
    await expect(
      readArchive(archive, () => true, { total: 100_000, file: 100_000 }),
    ).rejects.toThrow('The archive of the revision is larger than ECF reads.');
    // Within the limit it is read.
    const read = await readArchive(archive, () => true, { total: 2_000_000, file: 2_000_000 });
    expect(read.files.get('src/large.txt')?.length).toBe(1024 * 1024);
  });

  it('leaves out a file larger than the limit for one file, says so, and reads the others', async () => {
    const archive = archiveOf({
      'src/small.abap': 'REPORT zsmall.',
      'src/exactly.txt': 'x'.repeat(1000),
      'src/large.txt': 'x'.repeat(1001),
    });
    const read = await readArchive(archive, () => true, { total: 1_000_000, file: 1000 });
    expect([...read.files.keys()]).toEqual(['src/small.abap', 'src/exactly.txt']);
    expect(read.skipped).toEqual([{ path: 'src/large.txt', reason: 'too large' }]);
  });

  it('does not name a large file nobody wanted', async () => {
    const archive = archiveOf({ 'src/a.abap': 'REPORT za.', 'docs/large.txt': 'x'.repeat(5000) });
    const read = await readArchive(archive, (path) => path.startsWith('src/'), {
      total: 1_000_000,
      file: 1000,
    });
    expect([...read.files.keys()]).toEqual(['src/a.abap']);
    expect(read.skipped).toEqual([]);
  });

  it('refuses what is no archive, and an archive whose sizes cannot be read', async () => {
    await expect(readArchive(new TextEncoder().encode('<html>Not found</html>'))).rejects.toThrow(
      'What GitHub sent as the archive of the revision is no archive.',
    );
    const header = new Uint8Array(512);
    header.set(new TextEncoder().encode('root/a.txt'), 0);
    // A size that is no number in the place of the size.
    header.set(new TextEncoder().encode('zzzzzzzzzzz\0'), 124);
    header.set(new TextEncoder().encode('0'), 156);
    await expect(
      readArchive(gzipSync(Buffer.concat([header, new Uint8Array(1024)]))),
    ).rejects.toThrow('The archive of the revision is damaged.');
  });
});
