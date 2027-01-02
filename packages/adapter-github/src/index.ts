/**
 * Outbound adapter to GitHub (requirements GIT-04; architecture AD-06).
 *
 * ECF acts at GitHub as a GitHub App: under a name of its own, with the permissions the App was
 * granted, on the repositories it is installed on. The App has no permission to change the files
 * of pipelines, so nothing ECF does can change what a pipeline runs.
 *
 * This package is the only one that speaks to GitHub.
 */
import type {
  Delivery,
  GitAccount,
  GitCapabilities,
  GitProviderPort,
  GitRepository,
  RepositoryInfo,
} from '@ecf/core';
import { Api, type ApiOptions, type Fetch, GitHubError, path } from './api.ts';
import { AppAuth } from './app-auth.ts';
import { readDelivery } from './deliveries.ts';
import { accountOf, GitHubRepository, repositoryInfoOf } from './repository.ts';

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
/** How many repositories a list for a person holds at most. */
const REPOSITORIES_LISTED = 1000;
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
  private readonly known = new Map<string, GitRepository>();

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
    let repository = this.known.get(name);
    if (!repository) {
      repository = new GitHubRepository(this.api, this.auth, name);
      this.known.set(name, repository);
    }
    return repository;
  }

  /**
   * The repositories the App is installed on, over all its installations, by name. Read with a
   * token that sees nothing but which repositories there are.
   */
  async repositories(): Promise<{
    readonly repositories: readonly RepositoryInfo[];
    readonly complete: boolean;
  }> {
    const found = new Map<string, RepositoryInfo>();
    let complete = true;
    for (const installation of await this.auth.installationIds()) {
      const room = REPOSITORIES_LISTED - found.size;
      if (room <= 0) {
        complete = false;
        break;
      }
      const read = await this.api.list<Readonly<Record<string, unknown>>>(
        '/installation/repositories',
        // The address is the same for every installation: the token says whose list it is.
        { token: await this.auth.listingToken(installation), whose: String(installation) },
        room,
        (page) => (page as { repositories?: unknown } | undefined)?.repositories,
      );
      complete &&= read.complete;
      for (const row of read.entries) {
        const info = repositoryInfoOf(row);
        if (info.name !== '') found.set(info.name, info);
      }
    }
    return {
      repositories: [...found.values()]
        .sort((one, other) => one.name.localeCompare(other.name, 'en'))
        .slice(0, REPOSITORIES_LISTED),
      complete: complete && found.size <= REPOSITORIES_LISTED,
    };
  }

  /**
   * @throws When the App is installed nowhere: GitHub answers an App only through one of its
   *   installations.
   */
  async keyRefused(): Promise<string | undefined> {
    try {
      // What GitHub knows of the App. Asked with the token the App signs with its key.
      await this.api.json('/app', { token: this.auth.appToken() });
      return undefined;
    } catch (error) {
      // An App that was deleted is not found.
      if (error instanceof GitHubError && (error.status === 401 || error.status === 404)) {
        return `${error.message}. Check the id and the private key of the GitHub App.`;
      }
      throw error;
    }
  }

  async account(id: string): Promise<GitAccount | null> {
    if (!/^\d{1,20}$/.test(id)) return null;
    const [installation] = await this.auth.installationIds();
    if (installation === undefined) {
      throw new Error(
        'The GitHub App of ECF is installed nowhere, so GitHub cannot be asked about an account.',
      );
    }
    const answer = await this.api.json<Readonly<Record<string, unknown>>>(
      path('user', id),
      { token: await this.auth.listingToken(installation) },
      [404],
    );
    if (answer.status === 404 || answer.body === undefined) return null;
    const account = accountOf(answer.body);
    return account.id === id ? account : null;
  }

  delivery(headers: Readonly<Record<string, string | undefined>>, body: Uint8Array): Delivery {
    return readDelivery(this.secret, headers, body);
  }
}
