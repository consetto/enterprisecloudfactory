/**
 * Outbound adapter to GitHub (requirements GIT-04; architecture AD-06).
 *
 * ECF acts at GitHub as a GitHub App: under a name of its own, with the permissions the App was
 * granted, on the repositories it is installed on. The App has no permission to change the files
 * of pipelines, so nothing ECF does can change what a pipeline runs.
 *
 * This package is the only one that speaks to GitHub.
 */
import type { Delivery, GitCapabilities, GitProviderPort, GitRepository } from '@ecf/core';
import { Api, type ApiOptions, type Fetch } from './api.ts';
import { AppAuth } from './app-auth.ts';
import { readDelivery } from './deliveries.ts';
import { GitHubRepository } from './repository.ts';

export { API_VERSION, GitHubError } from './api.ts';
export { SCOPES, type Scope } from './app-auth.ts';

export interface GitHubConnection {
  /** The client id or the App id of the GitHub App. Not a secret. */
  appId: string;
  /** The private key of the App, in PEM. */
  privateKey: string;
  /** The secret GitHub signs its deliveries with. Without it deliveries are refused. */
  webhookSecret?: string;
  /** The address of the REST interface. GitHub's own, when not set. */
  apiUrl?: string;
  /** For tests: what is called instead of the network. */
  fetch?: Fetch;
  /** For tests: the time. */
  now?: () => number;
  /** For tests: how pauses are waited, and the limits of a call. */
  api?: ApiOptions;
}

const GITHUB = 'https://api.github.com';
const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

export class GitHub implements GitProviderPort {
  readonly label = 'GitHub';
  readonly capabilities: GitCapabilities = {
    checkRuns: true,
    protection: true,
    appIdentity: true,
  };
  private readonly api: Api;
  private readonly auth: AppAuth;
  private readonly secret: string | undefined;
  private readonly repositories = new Map<string, GitRepository>();

  /** @throws When the connection is one ECF does not open. Nothing of the key is in the message. */
  constructor(connection: GitHubConnection) {
    if (!/^[\w.-]{1,60}$/.test(connection.appId)) {
      throw new Error('The id of the GitHub App has a form that no id has.');
    }
    let url: URL;
    try {
      url = new URL(connection.apiUrl ?? GITHUB);
    } catch {
      throw new Error('The address of GitHub is no address.');
    }
    // Tokens travel with every call. Unprotected they may only travel on this machine.
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && LOOPBACK.has(url.hostname))) {
      throw new Error('GitHub is reached over https, or over http on this machine only.');
    }
    this.api = new Api(url.toString(), connection.fetch ?? ((input, init) => fetch(input, init)), {
      ...(connection.now ? { now: connection.now } : {}),
      ...connection.api,
    });
    this.auth = new AppAuth(this.api, connection.appId, connection.privateKey, connection.now);
    this.secret = connection.webhookSecret?.trim() || undefined;
  }

  repository(name: string): GitRepository {
    let repository = this.repositories.get(name);
    if (!repository) {
      repository = new GitHubRepository(this.api, this.auth, name);
      this.repositories.set(name, repository);
    }
    return repository;
  }

  delivery(headers: Readonly<Record<string, string | undefined>>, body: Uint8Array): Delivery {
    return readDelivery(this.secret, headers, body);
  }
}
