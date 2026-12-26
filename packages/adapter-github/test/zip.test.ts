import { describe, expect, it } from 'vitest';
import { readZip } from '../src/zip.ts';
import { zipOf } from './zip-of.ts';

const text = (bytes: Uint8Array | undefined) => new TextDecoder().decode(bytes);

describe('reading what a job stored', () => {
  it('unpacks files that are deflated or stored, by path', () => {
    const files = readZip(
      zipOf([
        { name: 'result.json', content: '{"state":"completed"}' },
        { name: 'logs/transcript.jsonl', content: 'line\n'.repeat(500), stored: true },
        { name: 'logs/', content: '', stored: true },
      ]),
      1_000_000,
    );
    expect([...files.keys()]).toEqual(['result.json', 'logs/transcript.jsonl']);
    expect(text(files.get('result.json'))).toBe('{"state":"completed"}');
    expect(files.get('logs/transcript.jsonl')?.length).toBe(2500);
  });

  it('refuses an archive whose files hold more than the limit, before unpacking', () => {
    expect(() => readZip(zipOf([{ name: 'a', content: 'x'.repeat(5000) }]), 4999)).toThrow(
      /more than 4999 bytes/,
    );
  });

  it('refuses an entry that unpacks to more than it states', () => {
    const lying = zipOf([{ name: 'a', content: 'x'.repeat(100_000), statedSize: 10 }]);
    expect(() => readZip(lying, 1_000_000)).toThrow(/cannot be unpacked to the size it states/);
  });

  it('refuses an entry that does not match its checksum', () => {
    expect(() => readZip(zipOf([{ name: 'a', content: 'abc', checksum: 1 }]), 100)).toThrow(
      /does not match its checksum/,
    );
  });

  it('refuses paths that leave the archive, encrypted entries and what is no archive', () => {
    for (const name of ['../evil', '/etc/passwd', 'a/../../b', 'a\\b']) {
      expect(() => readZip(zipOf([{ name, content: 'x' }]), 100), name).toThrow(
        /leaves the archive/,
      );
    }
    expect(() => readZip(zipOf([{ name: 'a', content: 'x', flags: 1 }]), 100)).toThrow(/encrypted/);
    expect(() =>
      readZip(new TextEncoder().encode('not a zip at all, just some text'), 100),
    ).toThrow(/no end record/);
  });

  it('refuses the format for large archives, which states its sizes elsewhere', () => {
    const archive = zipOf([{ name: 'a', content: 'abc' }]);
    // The end record says so by the highest number in the place of the count.
    const counted = Uint8Array.from(archive);
    new DataView(counted.buffer).setUint16(counted.length - 22 + 10, 0xffff, true);
    expect(() => readZip(counted, 100)).toThrow(/format for large archives/);
    // An entry says so by the highest number in the place of its size.
    const sized = zipOf([{ name: 'a', content: 'abc', statedSize: 0xffffffff }]);
    expect(() => readZip(sized, 100)).toThrow(/format for large archives/);
  });

  it('refuses an archive whose directory or entries are damaged', () => {
    const archive = zipOf([{ name: 'a', content: 'abc', stored: true }]);
    const end = archive.length - 22;
    const directoryAt = new DataView(archive.buffer).getUint32(end + 16, true);
    const patched = (change: (view: DataView) => void) => {
      const copy = Uint8Array.from(archive);
      change(new DataView(copy.buffer));
      return copy;
    };
    // The entry does not start where the directory says.
    expect(() =>
      readZip(
        patched((view) => view.setUint32(0, 0, true)),
        100,
      ),
    ).toThrow(/the entry a is damaged/);
    expect(() =>
      readZip(
        patched((view) => view.setUint32(directoryAt, 0, true)),
        100,
      ),
    ).toThrow(/its directory is damaged/);
    // The directory is said to reach beyond the end record.
    expect(() =>
      readZip(
        patched((view) => view.setUint32(end + 12, 5000, true)),
        100,
      ),
    ).toThrow(/its directory lies outside of it/);
    // The entry is said to hold more bytes than the archive has.
    expect(() =>
      readZip(
        patched((view) => view.setUint32(directoryAt + 20, 5000, true)),
        100,
      ),
    ).toThrow(/the entry a is cut off/);
  });

  it('refuses an entry that is packed in a way it does not unpack', () => {
    const archive = zipOf([{ name: 'a', content: 'abc' }]);
    const view = new DataView(archive.buffer);
    const directoryAt = view.getUint32(archive.length - 22 + 16, true);
    // 12 is bzip2: a valid way of packing, and none a job of GitHub uses.
    view.setUint16(directoryAt + 10, 12, true);
    expect(() => readZip(archive, 100)).toThrow(/packed in a way that is not supported/);
  });

  it('refuses an archive that holds a path twice', () => {
    const twice = zipOf([
      { name: 'result.json', content: '{"state":"completed"}' },
      { name: 'result.json', content: '{"state":"failed"}' },
    ]);
    expect(() => readZip(twice, 1000)).toThrow(/it holds result.json twice/);
  });

  it('refuses an archive with more entries than a step stores', () => {
    const many = Array.from({ length: 51 }, (_, index) => ({ name: `f${index}`, content: 'x' }));
    expect(() => readZip(zipOf(many), 1000)).toThrow(/51 entries/);
  });
});
