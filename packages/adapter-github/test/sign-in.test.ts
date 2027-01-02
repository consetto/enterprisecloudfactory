import { createVerify } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { GitHub } from '../src/index.ts';
import { fakeGitHub, PRIVATE_KEY, PUBLIC_KEY, REPOSITORY, ROOT } from './fake-github.ts';

const info = { [`GET ${ROOT}`]: () => ({ json: { id: 1, full_name: REPOSITORY } }) };

describe('the sign-in of ECF at GitHub as an App', () => {
  it('proves itself with a token signed by the private key, dated back a minute and short-lived', async () => {
    const now = Date.parse('2026-12-04T10:00:00Z');
    const { repository, calls } = fakeGitHub(info, { now: () => now });
    await repository.info();
    const own = calls[0]?.token ?? '';
    const [header = '', claims = '', signature = ''] = own.split('.');
    expect(JSON.parse(Buffer.from(header, 'base64url').toString())).toEqual({
      alg: 'RS256',
      typ: 'JWT',
    });
    expect(JSON.parse(Buffer.from(claims, 'base64url').toString())).toEqual({
      iat: now / 1000 - 60,
      exp: now / 1000 + 540,
      iss: 'Iv23liEXAMPLE',
    });
    expect(
      createVerify('RSA-SHA256')
        .update(`${header}.${claims}`)
        .verify(PUBLIC_KEY, Buffer.from(signature, 'base64url')),
    ).toBe(true);
  });

  it('says that its key is refused, and not when GitHub only does not answer (RUN-16)', async () => {
    const asking = (status: number) =>
      new GitHub({
        appId: 'Iv23liEXAMPLE',
        privateKey: PRIVATE_KEY,
        api: { pause: async () => {} },
        fetch: async (url) => {
          expect(url).toBe('https://api.github.com/app');
          return new Response(JSON.stringify({ message: 'Said by GitHub' }), { status });
        },
      }).keyRefused();
    expect(await asking(200)).toBeUndefined();
    expect(await asking(401)).toBe(
      'GitHub answered 401: Said by GitHub. Check the id and the private key of the GitHub App.',
    );
    await expect(asking(500)).rejects.toThrow('500');
  });

  it('asks for a token narrowed to the repository and to the permissions of the work', async () => {
    const { repository, calls, work } = fakeGitHub({
      ...info,
      [`POST ${ROOT}/statuses/abc`]: () => ({ status: 201, json: {} }),
    });
    await repository.info();
    await repository.setStatus('abc', { context: 'ecf', state: 'success', description: 'ok' });
    const asked = calls.filter((call) => call.path.endsWith('/access_tokens'));
    expect(asked.map((call) => call.body)).toEqual([
      {
        repositories: ['test-repo'],
        permissions: {
          contents: 'read',
          pull_requests: 'read',
          statuses: 'read',
          metadata: 'read',
        },
      },
      {
        repositories: ['test-repo'],
        permissions: { checks: 'write', statuses: 'write', metadata: 'read' },
      },
    ]);
    // Each call carries the token of its kind of work, and the version of the interface.
    expect(work().map((call) => call.token)).toEqual([
      'ghs_contents+metadata+pull_requests+statuses_1',
      'ghs_checks+metadata+statuses_2',
    ]);
    expect(work()[0]?.headers).toMatchObject({
      accept: 'application/vnd.github+json',
      'x-github-api-version': '2026-03-10',
      'user-agent': 'enterprise-cloud-factory',
    });
  });

  it('keeps a token while it lives and replaces it five minutes before it ends', async () => {
    let now = Date.parse('2026-12-04T10:00:00Z');
    const { repository, calls } = fakeGitHub(info, { now: () => now });
    const asked = () => calls.filter((call) => call.path.endsWith('/access_tokens')).length;
    await repository.info();
    now += 54 * 60_000;
    await repository.info();
    expect(asked()).toBe(1);
    now += 2 * 60_000;
    await repository.info();
    expect(asked()).toBe(2);
    // The installation is looked up once.
    expect(calls.filter((call) => call.path.endsWith('/installation'))).toHaveLength(1);
  });

  it('says so when the App is not installed on the repository, and asks again the next time', async () => {
    const { repository, calls } = fakeGitHub(info, { installed: false });
    await expect(repository.info()).rejects.toThrow(
      'The GitHub App of ECF is not installed on the repository consetto/test-repo.',
    );
    await expect(repository.info()).rejects.toThrow('not installed');
    expect(calls.filter((call) => call.path.endsWith('/installation'))).toHaveLength(2);
  });

  it('looks the installation up again when GitHub no longer has the one it remembers', async () => {
    // Removed and installed anew, the App has another installation: the old id answers 404.
    let installation = 77;
    const now = Date.parse('2026-12-04T10:00:00Z');
    const until = (ms: number) => new Date(now + ms).toISOString();
    const { repository, calls } = fakeGitHub(
      {
        ...info,
        [`GET ${ROOT}/installation`]: () => ({ json: { id: installation } }),
        'POST /app/installations/77/access_tokens': () =>
          installation === 77
            ? { status: 201, json: { token: 'ghs_first', expires_at: until(60_000) } }
            : { status: 404, json: { message: 'Not Found' } },
        'POST /app/installations/78/access_tokens': () => ({
          status: 201,
          json: { token: 'ghs_second', expires_at: until(3_600_000) },
        }),
      },
      { now: () => now },
    );
    await repository.info();
    installation = 78;
    // The first token is about to end: a new one is asked for.
    await repository.info();
    expect(calls.at(-1)?.token).toBe('ghs_second');
    expect(
      calls.filter((call) => call.path.endsWith('/access_tokens')).map((call) => call.path),
    ).toEqual([
      '/app/installations/77/access_tokens',
      '/app/installations/77/access_tokens',
      '/app/installations/78/access_tokens',
    ]);
    // An installation that is gone for good is said once, not asked for without end.
    const gone = fakeGitHub({
      ...info,
      'POST /app/installations/77/access_tokens': () => ({
        status: 404,
        json: { message: 'Not Found' },
      }),
    });
    await expect(gone.repository.info()).rejects.toMatchObject({ status: 404 });
    expect(gone.calls.filter((call) => call.path.endsWith('/access_tokens'))).toHaveLength(2);
  });

  it('names the permissions when the App was not granted what the work needs', async () => {
    const { repository } = fakeGitHub({
      'POST /app/installations/77/access_tokens': () => ({
        status: 422,
        json: { message: 'The permissions requested are not granted to this installation.' },
      }),
    });
    await expect(repository.protection('main')).resolves.toMatchObject({ known: false });
    await expect(repository.info()).rejects.toThrow(
      'The GitHub App of ECF lacks a permission on consetto/test-repo: contents read, pull_requests read, statuses read, metadata read are needed.',
    );
  });

  it('refuses a key that is none and an address that is unprotected, without repeating the key', () => {
    expect(() => new GitHub({ appId: '123', privateKey: 'not a key at all' })).toThrow(
      'The private key of the GitHub App cannot be read as a private key.',
    );
    expect(
      () =>
        new GitHub({ appId: '123', privateKey: PRIVATE_KEY, apiUrl: 'http://github.example.com' }),
    ).toThrow('GitHub is reached over https, or over http on this machine only.');
    expect(() => new GitHub({ appId: 'an id\nwith a line', privateKey: PRIVATE_KEY })).toThrow(
      'The id of the GitHub App has a form that no id has.',
    );
    const local = new GitHub({
      appId: '123',
      privateKey: PRIVATE_KEY,
      apiUrl: 'http://127.0.0.1:9',
    });
    expect(() => local.repository('no-owner')).toThrow('owner/name is expected');
    // A part of dots would lead the address away from the repository.
    expect(() => local.repository('../..')).toThrow('owner/name is expected');
    expect(() => local.repository('consetto/..')).toThrow('owner/name is expected');
    expect(() => local.repository('consetto/.github')).not.toThrow();
  });
});
