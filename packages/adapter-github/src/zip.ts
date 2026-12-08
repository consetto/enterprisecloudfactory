/**
 * Reads the zip archive in which GitHub hands out what a workflow run stored.
 *
 * The archive is written by a job, so nothing in it is trusted: the sizes it states are checked
 * before anything is unpacked, each file is unpacked up to its stated size only, and its checksum
 * is compared. Only what such an archive contains is understood: files that are stored or
 * deflated. Archives in the large format, encrypted entries and other methods are refused.
 */
import { crc32, inflateRawSync } from 'node:zlib';

const END = 0x06054b50;
const ENTRY = 0x02014b50;
const LOCAL = 0x04034b50;
/** An archive of a step holds a handful of files. */
const MAX_ENTRIES = 50;

/**
 * @param limit The most bytes the unpacked files may hold together.
 * @returns The files by path, with `/` between the parts.
 * @throws When the bytes are no such archive, or it holds more than the limit.
 */
export function readZip(bytes: Uint8Array, limit: number): Map<string, Uint8Array> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const fail = (what: string): never => {
    throw new Error(`The archive cannot be read: ${what}.`);
  };

  // The end record is the last thing in the file, followed at most by a comment.
  let end = -1;
  for (let at = bytes.length - 22; at >= Math.max(0, bytes.length - 22 - 65_535); at -= 1) {
    if (view.getUint32(at, true) === END) {
      end = at;
      break;
    }
  }
  if (end < 0) fail('it has no end record');
  const count = view.getUint16(end + 10, true);
  const directorySize = view.getUint32(end + 12, true);
  const directoryAt = view.getUint32(end + 16, true);
  if (count === 0xffff || directorySize === 0xffffffff || directoryAt === 0xffffffff) {
    fail('it is in the format for large archives');
  }
  if (count > MAX_ENTRIES) fail(`it holds ${count} entries, more than ${MAX_ENTRIES}`);
  if (directoryAt + directorySize > end) fail('its directory lies outside of it');

  interface Entry {
    name: string;
    method: number;
    checksum: number;
    packed: number;
    size: number;
    at: number;
  }
  const entries: Entry[] = [];
  let at = directoryAt;
  let total = 0;
  for (let index = 0; index < count; index += 1) {
    if (at + 46 > end || view.getUint32(at, true) !== ENTRY) fail('its directory is damaged');
    const flags = view.getUint16(at + 8, true);
    const nameLength = view.getUint16(at + 28, true);
    const extraLength = view.getUint16(at + 30, true);
    const commentLength = view.getUint16(at + 32, true);
    const entry: Entry = {
      name: new TextDecoder('utf-8').decode(bytes.subarray(at + 46, at + 46 + nameLength)),
      method: view.getUint16(at + 10, true),
      checksum: view.getUint32(at + 16, true),
      packed: view.getUint32(at + 20, true),
      size: view.getUint32(at + 24, true),
      at: view.getUint32(at + 42, true),
    };
    at += 46 + nameLength + extraLength + commentLength;
    if (entry.name.endsWith('/')) continue;
    if ((flags & 1) !== 0) fail(`the entry ${entry.name} is encrypted`);
    if (entry.packed === 0xffffffff || entry.size === 0xffffffff) {
      fail('it is in the format for large archives');
    }
    if (
      entry.name === '' ||
      entry.name.startsWith('/') ||
      entry.name.includes('\\') ||
      entry.name.split('/').some((part) => part === '' || part === '.' || part === '..')
    ) {
      fail('an entry has a path that leaves the archive');
    }
    total += entry.size;
    if (total > limit) fail(`its files hold more than ${limit} bytes`);
    entries.push(entry);
  }

  const files = new Map<string, Uint8Array>();
  for (const entry of entries) {
    if (entry.at + 30 > bytes.length || view.getUint32(entry.at, true) !== LOCAL) {
      fail(`the entry ${entry.name} is damaged`);
    }
    const from =
      entry.at + 30 + view.getUint16(entry.at + 26, true) + view.getUint16(entry.at + 28, true);
    if (from + entry.packed > bytes.length) fail(`the entry ${entry.name} is cut off`);
    const packed = bytes.subarray(from, from + entry.packed);
    let content: Uint8Array;
    if (entry.method === 0) {
      content = packed;
    } else if (entry.method === 8) {
      try {
        // Never more than the entry states: an entry that unpacks to more is refused.
        content = inflateRawSync(packed, { maxOutputLength: Math.max(entry.size, 1) });
      } catch {
        return fail(`the entry ${entry.name} cannot be unpacked to the size it states`);
      }
    } else {
      return fail(`the entry ${entry.name} is packed in a way that is not supported`);
    }
    if (content.length !== entry.size || crc32(content) !== entry.checksum) {
      fail(`the entry ${entry.name} does not match its checksum`);
    }
    if (files.has(entry.name)) fail(`it holds ${entry.name} twice`);
    files.set(entry.name, content);
  }
  return files;
}
