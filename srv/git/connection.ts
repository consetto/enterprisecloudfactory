/**
 * The connection of this installation to GitHub, as a GitHub App (requirements GIT-04, NFR-03;
 * architecture AD-06).
 *
 * The id of the App and its private key come from the configuration of the backend
 * (`cds.requires.github.credentials`), which a platform fills from a service binding, or from the
 * environment: ECF_GITHUB_APP_ID, and either ECF_GITHUB_APP_KEY_FILE, the path of the key file, or
 * ECF_GITHUB_APP_KEY, the key itself. ECF_GITHUB_WEBHOOK_SECRET is the secret GitHub signs its
 * deliveries with; without it deliveries are refused and ECF reads at intervals only. The key
 * is never written to a file of the repository and never logged.
 */
import { readFileSync } from 'node:fs';
import { GitHub, type GitHubConnection } from '@ecf/adapter-github';
import type { GitProviderPort } from '@ecf/core';
import cds from '@sap/cds';

interface GitHubSettings {
  requires?: { github?: { credentials?: Partial<GitHubConnection> & { keyFile?: string } } };
}

/**
 * The configured connection, or nothing when none is configured.
 *
 * @throws When a key file is named and cannot be read.
 */
export function configuredGitHub(
  env: Readonly<Record<string, string | undefined>> = process.env,
): GitHubConnection | undefined {
  const bound = (cds.env as unknown as GitHubSettings).requires?.github?.credentials ?? {};
  const appId = bound.appId ?? env.ECF_GITHUB_APP_ID;
  const keyFile = bound.keyFile ?? env.ECF_GITHUB_APP_KEY_FILE;
  let privateKey = bound.privateKey ?? env.ECF_GITHUB_APP_KEY;
  if (!privateKey && keyFile) {
    try {
      privateKey = readFileSync(keyFile, 'utf8');
    } catch {
      throw new Error(`The key file of the GitHub App cannot be read: ${keyFile}`);
    }
  }
  if (!appId || !privateKey) return undefined;
  const webhookSecret = bound.webhookSecret ?? env.ECF_GITHUB_WEBHOOK_SECRET;
  const apiUrl = bound.apiUrl ?? env.ECF_GITHUB_API_URL;
  return {
    appId: appId.trim(),
    privateKey,
    ...(webhookSecret ? { webhookSecret } : {}),
    ...(apiUrl ? { apiUrl } : {}),
  };
}

export function createGitProvider(connection: GitHubConnection): GitProviderPort {
  return new GitHub(connection);
}
