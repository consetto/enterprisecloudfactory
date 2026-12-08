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

  it('refuses an archive with more entries than a step stores', () => {
    const many = Array.from({ length: 51 }, (_, index) => ({ name: `f${index}`, content: 'x' }));
    expect(() => readZip(zipOf(many), 1000)).toThrow(/51 entries/);
  });
});
