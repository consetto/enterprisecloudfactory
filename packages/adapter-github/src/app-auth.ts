/**
 * How ECF signs in at GitHub as a GitHub App (architecture AD-06).
 *
 * The App proves itself with a token it signs with its private key. With that it asks for a token
 * of the installation, which lives for an hour. ECF asks for each token narrowed to one
 * repository and to the permissions of one kind of work, so that a token that leaks opens little.
 * The private key never leaves this module.
 */
import { createPrivateKey, createSign, type KeyObject } from 'node:crypto';
import { type Api, GitHubError, path } from './api.ts';

/** The kinds of work ECF asks a token for, each with the permissions it needs. */
export const SCOPES = {
  /** Files, revisions, pull requests, reviews and statuses, read. */
  read: { contents: 'read', pull_requests: 'read', statuses: 'read', metadata: 'read' },
  /** Branches and commits. */
  code: { contents: 'write', metadata: 'read' },
  /**
   * Pull requests and comments on them. GitHub opens a pull request only for a token that can
   * read both branches, and refuses otherwise with "not all refs are readable".
   */
  pullRequests: { pull_requests: 'write', contents: 'read', metadata: 'read' },
  /** Check results and statuses of a commit. */
  checks: { checks: 'write', statuses: 'write', metadata: 'read' },
  /** How a branch is protected. */
  settings: { administration: 'read', metadata: 'read' },
  /** Starting a workflow, reading its run and what it stored. */
  pipelines: { actions: 'write', metadata: 'read' },
} as const satisfies Record<string, Record<string, 'read' | 'write'>>;

export type Scope = keyof typeof SCOPES;

/** The App's own token lives this long. GitHub allows ten minutes. */
const APP_TOKEN_SECONDS = 9 * 60;
/** GitHub asks to date the token a minute back, for clocks that differ. */
const CLOCK_DRIFT_SECONDS = 60;
/** A token is replaced this long before it ends. */
const RENEW_BEFORE_MS = 5 * 60_000;

const base64url = (value: string | Buffer): string => Buffer.from(value).toString('base64url');

interface Held {
  readonly token: string;
  readonly until: number;
}

export class AppAuth {
  private readonly api: Api;
  private readonly appId: string;
  private readonly key: KeyObject;
  private readonly now: () => number;
  private own: Held | undefined;
  private readonly installations = new Map<string, Promise<number>>();
  private readonly tokens = new Map<string, Promise<Held>>();
  /** Tokens of a whole installation that only read what it holds, by its id. */
  private readonly listing = new Map<number, Promise<Held>>();

  /**
   * @param appId The client id or the App id of the App.
   * @param privateKey The private key as GitHub hands it out, in PEM.
   * @throws When the key is no private key.
   */
  constructor(api: Api, appId: string, privateKey: string, now: () => number = Date.now) {
    this.api = api;
    this.appId = appId;
    this.now = now;
    try {
      this.key = createPrivateKey(privateKey);
    } catch {
      // Nothing of the key goes into the message.
      throw new Error('The private key of the GitHub App cannot be read as a private key.');
    }
    if (this.key.asymmetricKeyType !== 'rsa') {
      throw new Error('The private key of the GitHub App is not an RSA key.');
    }
  }

  /** The token with which the App speaks for itself. */
  appToken(): string {
    const now = this.now();
    if (this.own && this.own.until - 60_000 > now) return this.own.token;
    const issued = Math.floor(now / 1000) - CLOCK_DRIFT_SECONDS;
    const expires = Math.floor(now / 1000) + APP_TOKEN_SECONDS;
    const unsigned = `${base64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))}.${base64url(
      JSON.stringify({ iat: issued, exp: expires, iss: this.appId }),
    )}`;
    const signature = createSign('RSA-SHA256').update(unsigned).sign(this.key);
    this.own = { token: `${unsigned}.${base64url(signature)}`, until: expires * 1000 };
    return this.own.token;
  }

  /**
   * The installation of the App that covers the repository.
   *
   * @throws When the App is not installed on it.
   */
  private installation(repository: string): Promise<number> {
    let found = this.installations.get(repository);
    if (!found) {
      const [owner = '', name = ''] = repository.split('/');
      found = this.api
        .json<{ id?: number }>(
          path('repos', owner, name, 'installation'),
          { token: this.appToken() },
          [404],
        )
        .then((answer) => {
          if (answer.status === 404 || typeof answer.body?.id !== 'number') {
            throw new Error(
              `The GitHub App of ECF is not installed on the repository ${repository}.`,
            );
          }
          return answer.body.id;
        });
      this.installations.set(repository, found);
      // A failure is not kept: the App may be installed a minute later.
      found.catch(() => this.installations.delete(repository));
    }
    return found;
  }

  /**
   * A token for one kind of work in one repository.
   *
   * @throws When the App is not installed on the repository, or was not granted a permission
   *   the work needs.
   */
  async token(repository: string, scope: Scope): Promise<string> {
    const key = `${repository} ${scope}`;
    const held = this.tokens.get(key);
    if (held) {
      const current = await held.catch(() => undefined);
      if (current && current.until - RENEW_BEFORE_MS > this.now()) return current.token;
    }
    const asked = this.ask(repository, scope);
    this.tokens.set(key, asked);
    try {
      return (await asked).token;
    } catch (error) {
      if (this.tokens.get(key) === asked) this.tokens.delete(key);
      throw error;
    }
  }

  /**
   * Another token for the same work, after GitHub did not take one: the App was installed anew
   * or lost a permission, and the token ECF kept died with that. The installation is looked up
   * again as well, because a new one has a new id.
   *
   * @param refused The token GitHub did not take. One that was replaced meanwhile is left.
   */
  async renewed(repository: string, scope: Scope, refused: string): Promise<string> {
    const key = `${repository} ${scope}`;
    const held = await this.tokens.get(key)?.catch(() => undefined);
    if (held === undefined || held.token === refused) {
      this.tokens.delete(key);
      this.installations.delete(repository);
    }
    return this.token(repository, scope);
  }

  /** The installations of the App, by their ids: one per organisation or account it is installed in. */
  async installationIds(): Promise<number[]> {
    const { entries } = await this.api.list<{ id?: unknown }>(path('app', 'installations'), {
      token: this.appToken(),
    });
    return entries.map((entry) => entry?.id).filter((id): id is number => typeof id === 'number');
  }

  /**
   * A token of a whole installation that reads nothing but what the installation holds: its
   * repositories by name, and what GitHub tells everyone. For a list a person chooses from.
   */
  async listingToken(installation: number): Promise<string> {
    const held = this.listing.get(installation);
    if (held) {
      const current = await held.catch(() => undefined);
      if (current && current.until - RENEW_BEFORE_MS > this.now()) return current.token;
    }
    const asked = this.api
      .json<{ token: string; expires_at: string }>(
        path('app', 'installations', installation, 'access_tokens'),
        {
          method: 'POST',
          token: this.appToken(),
          body: { permissions: { metadata: 'read' } },
          unpaced: true,
        },
      )
      .then(({ body }) => ({ token: body.token, until: Date.parse(body.expires_at) }));
    this.listing.set(installation, asked);
    try {
      return (await asked).token;
    } catch (error) {
      if (this.listing.get(installation) === asked) this.listing.delete(installation);
      throw error;
    }
  }

  private async ask(repository: string, scope: Scope, again = true): Promise<Held> {
    const installation = await this.installation(repository);
    const name = repository.split('/')[1] ?? '';
    try {
      const { body } = await this.api.json<{ token: string; expires_at: string }>(
        path('app', 'installations', installation, 'access_tokens'),
        {
          method: 'POST',
          token: this.appToken(),
          body: { repositories: [name], permissions: SCOPES[scope] },
          // Asking for a token writes nothing to a repository.
          unpaced: true,
        },
      );
      return { token: body.token, until: Date.parse(body.expires_at) };
    } catch (error) {
      // The installation ECF remembers is gone: the App was removed and installed anew, which
      // gives it another id. Looked up again, once.
      if (error instanceof GitHubError && error.status === 404 && again) {
        this.installations.delete(repository);
        return this.ask(repository, scope, false);
      }
      if (error instanceof GitHubError && error.status === 422) {
        throw new Error(
          `The GitHub App of ECF lacks a permission on ${repository}: ${Object.entries(
            SCOPES[scope],
          )
            .map(([permission, level]) => `${permission} ${level}`)
            .join(', ')} are needed. GitHub said: ${error.message}`,
        );
      }
      throw error;
    }
  }
}
