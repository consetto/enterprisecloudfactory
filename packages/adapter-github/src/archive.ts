/**
 * Reads the archive GitHub gives of a revision: a tar file, compressed with gzip. One call then
 * brings all files of a revision, where reading them one by one would take a call per file.
 *
 * Only what such an archive contains is understood: files, folders, and the two ways a long path
 * is written.
 *
 * Unpacking is not done on the thread that serves requests, and reading the files lets other
 * work in between: an archive may hold two hundred megabytes.
 */
import { promisify } from 'node:util';
import { gunzip } from 'node:zlib';

const unpack = promisify(gunzip);

/** After so many files the reading lets other work of the process take its turn. */
const FILES_PER_TURN = 200;

const BLOCK = 512;

export interface ArchiveLimits {
  /** The size of the unpacked archive, in bytes. A larger one is refused. */
  readonly total: number;
  /** A file larger than this is left out. */
  readonly file: number;
}

export const DEFAULT_LIMITS: ArchiveLimits = { total: 200 * 1024 * 1024, file: 2 * 1024 * 1024 };

export interface ArchiveFiles {
  readonly files: Map<string, string>;
  readonly skipped: { path: string; reason: string }[];
}

const text = new TextDecoder('utf-8', { fatal: true });
const latin = new TextDecoder('latin1');

const field = (block: Uint8Array, from: number, length: number): string => {
  const raw = block.subarray(from, from + length);
  const end = raw.indexOf(0);
  return latin.decode(end < 0 ? raw : raw.subarray(0, end));
};

/** The `path` of a pax header: records of the form `<length> <key>=<value>\n`. */
function paxPath(data: Uint8Array): string | undefined {
  let at = 0;
  while (at < data.length) {
    const space = data.indexOf(0x20, at);
    if (space < 0) break;
    const length = Number.parseInt(latin.decode(data.subarray(at, space)), 10);
    if (!Number.isFinite(length) || length <= 0) break;
    const record = new TextDecoder().decode(data.subarray(space + 1, at + length - 1));
    const equals = record.indexOf('=');
    if (record.slice(0, equals) === 'path') return record.slice(equals + 1);
    at += length;
  }
  return undefined;
}

/**
 * The text files of an archive of a revision.
 *
 * @param wanted Says for a path, without the folder the archive wraps everything in, whether the
 *   file is wanted.
 * @throws When the archive is not one, or is larger than the limit.
 */
export async function readArchive(
  archive: Uint8Array,
  wanted: (path: string) => boolean = () => true,
  limits: ArchiveLimits = DEFAULT_LIMITS,
): Promise<ArchiveFiles> {
  let tar: Uint8Array;
  try {
    tar = await unpack(archive, { maxOutputLength: limits.total });
  } catch (error) {
    const code = (error as { code?: string }).code;
    throw new Error(
      code === 'ERR_BUFFER_TOO_LARGE'
        ? 'The archive of the revision is larger than ECF reads.'
        : 'What GitHub sent as the archive of the revision is no archive.',
    );
  }
  const files = new Map<string, string>();
  const skipped: { path: string; reason: string }[] = [];
  let longPath: string | undefined;
  let entries = 0;
  for (let at = 0; at + BLOCK <= tar.length; ) {
    entries += 1;
    if (entries % FILES_PER_TURN === 0) await new Promise((resolve) => setImmediate(resolve));
    const header = tar.subarray(at, at + BLOCK);
    if (header.every((byte) => byte === 0)) break;
    const size = Number.parseInt(field(header, 124, 12).trim() || '0', 8);
    if (!Number.isFinite(size) || size < 0)
      throw new Error('The archive of the revision is damaged.');
    const type = String.fromCharCode(header[156] ?? 0);
    const data = tar.subarray(at + BLOCK, at + BLOCK + size);
    at += BLOCK + Math.ceil(size / BLOCK) * BLOCK;
    if (type === 'x') {
      longPath = paxPath(data) ?? longPath;
      continue;
    }
    if (type === 'L') {
      longPath = new TextDecoder().decode(data).replace(/\0+$/, '');
      continue;
    }
    if (type === 'g') continue;
    const prefix = field(header, 345, 155);
    const name =
      longPath ?? (prefix ? `${prefix}/${field(header, 0, 100)}` : field(header, 0, 100));
    longPath = undefined;
    if (type !== '0' && type !== '\0') continue;
    // Everything lies in one folder named after the repository and the commit.
    const path = name.slice(name.indexOf('/') + 1);
    if (path === '' || !wanted(path)) continue;
    if (size > limits.file) {
      skipped.push({ path, reason: 'too large' });
      continue;
    }
    try {
      files.set(path, text.decode(data));
    } catch {
      skipped.push({ path, reason: 'not text' });
    }
  }
  return { files, skipped };
}
