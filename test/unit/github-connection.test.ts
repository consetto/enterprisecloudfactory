import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';
import { configuredGitHub } from '../../srv/git/connection.ts';

describe('configured connection to GitHub', () => {
  const KEY = '-----BEGIN RSA PRIVATE KEY-----\nnot a real key\n-----END RSA PRIVATE KEY-----\n';

  it('is read from the environment, with the key itself or the file that holds it', () => {
    expect(configuredGitHub({ ECF_GITHUB_APP_ID: ' Iv23li ', ECF_GITHUB_APP_KEY: KEY })).toEqual({
      appId: 'Iv23li',
      privateKey: KEY,
    });
    const folder = mkdtempSync(join(tmpdir(), 'ecf-'));
    try {
      const file = join(folder, 'app.pem');
      writeFileSync(file, KEY);
      expect(
        configuredGitHub({
          ECF_GITHUB_APP_ID: '12345',
          ECF_GITHUB_APP_KEY_FILE: file,
          ECF_GITHUB_WEBHOOK_SECRET: 'secret',
          ECF_GITHUB_API_URL: 'https://github.example.com/api/v3',
        }),
      ).toEqual({
        appId: '12345',
        privateKey: KEY,
        webhookSecret: 'secret',
        apiUrl: 'https://github.example.com/api/v3',
      });
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });

  it('is absent unless id and key are there, so that the backend starts without GitHub', () => {
    expect(configuredGitHub({})).toBeUndefined();
    expect(configuredGitHub({ ECF_GITHUB_APP_ID: '12345' })).toBeUndefined();
    expect(configuredGitHub({ ECF_GITHUB_APP_KEY: KEY })).toBeUndefined();
  });

  it('says which file it could not read, and nothing of a key', () => {
    expect(() =>
      configuredGitHub({ ECF_GITHUB_APP_ID: '12345', ECF_GITHUB_APP_KEY_FILE: '/nowhere/app.pem' }),
    ).toThrow('The key file of the GitHub App cannot be read: /nowhere/app.pem');
  });
});

/**
 * One package talks to GitHub (architecture, sections 5.2 and 5.4). Everything else reaches a
 * git provider through the port, so that the narrowed tokens and the absence of an operation
 * that merges cannot be bypassed by a second client built somewhere else.
 */
describe('the GitHub adapter', () => {
  const ROOT = join(import.meta.dirname, '..', '..');

  function sourceFiles(dir: string): string[] {
    return readdirSync(dir).flatMap((name) => {
      const path = join(dir, name);
      if (name === 'node_modules' || name === 'dist') return [];
      if (statSync(path).isDirectory()) return sourceFiles(path);
      return path.endsWith('.ts') ? [path] : [];
    });
  }
  const files = ['srv', 'db', 'packages']
    .flatMap((folder) => sourceFiles(join(ROOT, folder)))
    .map((file) => relative(ROOT, file));
  const containing = (pattern: RegExp) =>
    files.filter((file) => pattern.test(readFileSync(join(ROOT, file), 'utf8')));

  it('is imported by the connection module of the backend only', () => {
    expect(containing(/from\s+'@ecf\/adapter-github'/)).toEqual(['srv/git/connection.ts']);
  });

  it('is the only place that names the address of GitHub or signs a token for it', () => {
    const elsewhere = (file: string) =>
      !file.startsWith('packages/adapter-github/') && !file.includes('/test/');
    expect(containing(/api\.github\.com/).filter(elsewhere)).toEqual([]);
    expect(containing(/createSign\(/).filter(elsewhere)).toEqual([]);
  });

  it('has no operation that merges a pull request', () => {
    const adapter = files.filter((file) => file.startsWith('packages/adapter-github/src/'));
    for (const file of [...adapter, 'packages/core/src/git/port.ts']) {
      expect(readFileSync(join(ROOT, file), 'utf8'), file).not.toMatch(
        /\/merge\b|mergePullRequest/,
      );
    }
  });
});
