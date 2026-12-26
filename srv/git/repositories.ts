/**
 * The repository of a project and the accounts of the git provider (requirements D28, GOV-11).
 */
import {
  type BranchProtection,
  type GitAccount,
  type GitProviderPort,
  isRole,
  type MappedAccount,
  type RepositoryInfo,
} from '@ecf/core';
import cds from '@sap/cds';
import { recordAuditEvent } from '../audit/audit-store.ts';
import { gitProvider } from '../ports.ts';

const PROJECTS = 'ecf.Projects';
const ACCOUNTS = 'ecf.GitAccounts';

/** A request that cannot be carried out as asked; `status` is the HTTP status it deserves. */
export class GitError extends Error {
  override readonly name = 'GitError';
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/**
 * Whether a provider that failed asks to be left alone for a while: its rate limit is reached.
 * A pass over many pull requests ends then, because every further call would be told the same.
 */
export function asksToWait(error: unknown): boolean {
  const said = error as { status?: unknown; retryAfter?: unknown } | null | undefined;
  return typeof said?.retryAfter === 'number' || said?.status === 429;
}

/** Longest name of a branch ECF stores. */
const BRANCH_LENGTH = 200;

/**
 * Whether a text can be the name of a branch, by the rules of git for the name of a reference.
 * A name is part of the addresses ECF calls the provider at, and of what it stores and shows.
 */
export function isBranchName(name: string): boolean {
  if (name === '' || name.length > BRANCH_LENGTH || name === '@') return false;
  // Nothing a shell, a pattern or a revision of git gives a meaning, and no blank or control.
  for (const character of name) {
    const code = character.charCodeAt(0);
    if (code <= 32 || code === 127 || '~^:?*[\\'.includes(character)) return false;
  }
  if (name.includes('..') || name.includes('@{') || name.includes('//')) return false;
  if (name.startsWith('/') || name.startsWith('-') || name.endsWith('/') || name.endsWith('.')) {
    return false;
  }
  return name.split('/').every((part) => !part.startsWith('.') && !part.endsWith('.lock'));
}

export interface ConnectedRepository {
  readonly info: RepositoryInfo;
  /** The branch governing files are read from and pull requests go to. */
  readonly branch: string;
  /** How the branch pull requests go to is protected (GIT-13). */
  readonly protection: BranchProtection;
}

/**
 * Connects the repository of a project: checks that ECF reaches it, stores its name and its
 * default branch, and says how that branch is protected.
 *
 * @param name The name of the repository at the provider, or nothing to disconnect it.
 */
export async function connectRepository(
  provider: GitProviderPort,
  projectId: string,
  name: string | null,
  person: string,
  branch?: string,
): Promise<ConnectedRepository | null> {
  let connected: ConnectedRepository | null = null;
  if (name !== null && branch !== undefined && !isBranchName(branch)) {
    throw new GitError(400, 'The branch is not written as git names a branch.');
  }
  if (name !== null) {
    // Asked before any transaction is open: the answers can take seconds.
    let missing = false;
    try {
      const repository = provider.repository(name);
      const info = await repository.info();
      const governing = branch ?? info.defaultBranch;
      missing = branch !== undefined && (await repository.branchHead(branch)) === null;
      if (!missing) {
        connected = { info, branch: governing, protection: await repository.protection(governing) };
      }
    } catch (error) {
      throw new GitError(
        400,
        `${provider.label} does not let ECF work with "${name}": ${(error as Error).message}`,
      );
    }
    if (missing) throw new GitError(400, `${name} has no branch "${branch}".`);
  }
  const done = await cds.tx(async () => {
    const { SELECT, UPDATE } = cds.ql;
    const project = (await SELECT.one.from(PROJECTS).where({ ID: projectId }).forUpdate()) as
      | { repository: string | null }
      | undefined;
    if (!project) return false;
    await UPDATE.entity(PROJECTS)
      .set({
        repository: connected?.info.name ?? null,
        branch: connected?.branch ?? null,
      })
      .where({ ID: projectId });
    await recordAuditEvent({
      actor: { kind: 'person', id: person },
      action: 'project.repository-connected',
      subject: { type: 'project', id: projectId },
      details: {
        repository: connected?.info.name ?? null,
        before: project.repository,
        branch: connected?.branch ?? null,
        protected: connected === null ? null : connected.protection.known,
      },
    });
    return true;
  });
  if (!done) throw new GitError(404, 'This project is not connected.');
  return connected;
}

/**
 * Maps an account of the git provider to a person of ECF, or changes the mapping.
 *
 * The provider is asked who the account is: an id typed wrong would give the approvals of a
 * stranger the weight of the person, and a program approves nothing. The name stored is the one
 * the provider gives, since the name is what people recognise the account by.
 *
 * @param roles The roles the person holds, as the system admin confirms them.
 * @param provider The git provider to ask; the configured one when left out.
 */
export async function mapAccount(
  account: { accountId: string; login: string; person: string; roles: readonly string[] },
  administrator: string,
  provider: GitProviderPort | undefined = gitProvider(),
): Promise<void> {
  const accountId = account.accountId.trim();
  const person = account.person.trim();
  const unknown = account.roles.filter((role) => !isRole(role));
  if (!/^\d{1,20}$/.test(accountId)) {
    throw new GitError(400, 'The id of an account is the number the provider gives it.');
  }
  if (person === '') throw new GitError(400, 'The person the account belongs to is missing.');
  if (account.roles.length === 0 || unknown.length > 0) {
    throw new GitError(
      400,
      unknown.length > 0
        ? `ECF has no role called ${unknown.join(', ')}.`
        : 'At least one role is needed.',
    );
  }
  // Asked before any transaction is open: the answer can take seconds.
  if (!provider) {
    throw new GitError(
      503,
      'No connection to a git provider is configured, so ECF cannot check the account. It is mapped once the connection is there.',
    );
  }
  let found: GitAccount | null;
  try {
    found = await provider.account(accountId);
  } catch (error) {
    throw new GitError(
      503,
      `${provider.label} could not be asked about the account, so it is not mapped: ${(error as Error).message}`,
    );
  }
  if (!found) throw new GitError(400, `${provider.label} has no account with the id ${accountId}.`);
  if (found.kind !== 'person') {
    throw new GitError(
      400,
      `The account ${accountId} (${found.login}) is a program at ${provider.label}. Only the account of a person is mapped to a person.`,
    );
  }
  // The name of the provider; the one typed where a provider does not tell names.
  const login = (found.login || account.login).trim().slice(0, 100);
  await cds.tx(async () => {
    const { SELECT, UPSERT } = cds.ql;
    const before = (await SELECT.one.from(ACCOUNTS).where({ accountId }).forUpdate()) as
      | { person: string; roles: string }
      | undefined;
    await UPSERT.into(ACCOUNTS).entries({
      accountId,
      login,
      person,
      roles: [...new Set(account.roles)].sort().join(','),
      mappedAt: new Date().toISOString(),
      mappedBy: administrator,
    });
    await recordAuditEvent({
      actor: { kind: 'person', id: administrator },
      action: 'git-account.mapped',
      subject: { type: 'git-account', id: accountId },
      details: {
        login,
        person,
        roles: [...new Set(account.roles)].sort().join(','),
        before: before ? `${before.person} (${before.roles})` : null,
      },
    });
  });
}

/** Removes the mapping of an account. Its reviews count for nothing from then on. */
export async function unmapAccount(accountId: string, administrator: string): Promise<void> {
  const removed = await cds.tx(async () => {
    const { SELECT, DELETE } = cds.ql;
    const before = (await SELECT.one.from(ACCOUNTS).where({ accountId }).forUpdate()) as
      | { person: string; login: string }
      | undefined;
    if (!before) return false;
    await DELETE.from(ACCOUNTS).where({ accountId });
    await recordAuditEvent({
      actor: { kind: 'person', id: administrator },
      action: 'git-account.unmapped',
      subject: { type: 'git-account', id: accountId },
      details: { login: before.login, person: before.person },
    });
    return true;
  });
  if (!removed) throw new GitError(404, 'This account is not mapped.');
}

/** The mapped accounts, by the id the provider gives them. */
export async function mappedAccounts(): Promise<Map<string, MappedAccount>> {
  const rows = (await cds.tx(() => cds.ql.SELECT.from(ACCOUNTS))) as {
    accountId: string;
    person: string;
    roles: string;
  }[];
  return new Map(
    rows.map((row) => [row.accountId, { person: row.person, roles: row.roles.split(',') }]),
  );
}
