/**
 * Work items of SAP Cloud ALM for the work item port of the core domain.
 *
 * Here the names of Cloud ALM become the names of ECF, and here is the knowledge of how to read
 * "everything that changed since" from interfaces that answer in pages.
 */
import {
  ApiError,
  type CalmClients,
  isGuid,
  type ODataCollection,
  odataString,
  UnexpectedResponseError,
} from '@consetto/calm-client';
import {
  type ChangedWorkItems,
  type FeatureTransport,
  type FieldValue,
  isTimestamp,
  type KnowledgeDocument,
  type LinkedFeature,
  type WorkItem,
  type WorkItemDetail,
  type WorkItemKind,
  type WorkItemObject,
  type WorkItemPort,
  type WorkItemProject,
  type WorkItemRef,
  type WorkItemWriter,
} from '@ecf/core';
import { readFeatureDetail, readKnowledgeDocument, readTaskDetail } from './detail.ts';
import { CloudAlmWriter, linkedFeature } from './writer.ts';

/** Rows asked for per request. */
export const PAGE_SIZE = 500;

/** How often a read of several pages is repeated to get two passes that agree. */
const MAX_PASSES = 3;

type CloudAlmRecord = Record<string, unknown>;

const CUSTOM_FIELDS = Array.from({ length: 20 }, (_, n) => `customField${n + 1}`);

/** Fields of a task ECF watches: ECF's name, and the name in the Tasks interface. */
const TASK_FIELDS: readonly (readonly [string, string])[] = [
  ['title', 'title'],
  ['status', 'status'],
  ['subStatus', 'subStatus'],
  ['approvalState', 'approvalState'],
  ['assignee', 'assigneeId'],
  ['priority', 'priorityId'],
  ['parent', 'parentId'],
  ['release', 'releaseId'],
  ['scope', 'scopeId'],
  ['obsolete', 'obsolete'],
  ['tags', 'tags'],
  ...CUSTOM_FIELDS.map((name) => [name, name] as const),
];

/** Fields of a feature ECF watches: ECF's name, and the name in the Features interface. */
const FEATURE_FIELDS: readonly (readonly [string, string])[] = [
  ['title', 'title'],
  ['status', 'statusCode'],
  ['assignee', 'responsibleId'],
  ['priority', 'priorityCode'],
  ['release', 'releaseId'],
  ['scope', 'scopeId'],
  ['workstream', 'workstreamId'],
  ['tags', 'tags'],
];

const FEATURE_SELECT = [
  'uuid',
  'displayId',
  'projectId',
  'type',
  'modifiedAt',
  ...FEATURE_FIELDS.map(([, name]) => name),
].join(',');

function fieldValue(record: CloudAlmRecord, name: string, where: string): FieldValue {
  const value = record[name];
  if (value === undefined || value === null) return null;
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return value;
  }
  if (Array.isArray(value) && value.every((entry) => typeof entry === 'string')) {
    return value as string[];
  }
  throw new UnexpectedResponseError(`${where}: field "${name}" has a value ECF cannot watch`);
}

function text(record: CloudAlmRecord, name: string, where: string): string {
  const value = record[name];
  if (typeof value !== 'string' || value === '') {
    throw new UnexpectedResponseError(`${where}: "${name}" is missing`);
  }
  return value;
}

function workItem(
  kind: WorkItemKind,
  record: unknown,
  names: { id: string; changedAt: string; fields: readonly (readonly [string, string])[] },
): WorkItem {
  if (typeof record !== 'object' || record === null || Array.isArray(record)) {
    throw new UnexpectedResponseError(`Cloud ALM returned a ${kind} that is not an object`);
  }
  const row = record as CloudAlmRecord;
  const id = text(row, names.id, `a ${kind}`);
  const where = `${kind} ${id}`;
  const changedAt = text(row, names.changedAt, where);
  if (!isTimestamp(changedAt)) {
    throw new UnexpectedResponseError(`${where}: "${names.changedAt}" is not a time in UTC`);
  }
  return {
    kind,
    id,
    projectId: text(row, 'projectId', where),
    type: text(row, 'type', where),
    // A display id is assigned by Cloud ALM; where one is missing the key stands in for it.
    displayId: typeof row.displayId === 'string' && row.displayId !== '' ? row.displayId : id,
    changedAt,
    fields: Object.fromEntries(
      names.fields.map(([field, name]) => [field, fieldValue(row, name, where)]),
    ),
  };
}

/** A task of Cloud ALM as ECF's work item. Exported for tests. */
export const taskFromCloudAlm = (record: unknown): WorkItem =>
  workItem('task', record, { id: 'id', changedAt: 'lastChangedTimestamp', fields: TASK_FIELDS });

/** A feature of Cloud ALM as ECF's work item. Exported for tests. */
export const featureFromCloudAlm = (record: unknown): WorkItem =>
  workItem('feature', record, { id: 'uuid', changedAt: 'modifiedAt', fields: FEATURE_FIELDS });

/** The type Cloud ALM gives the tasks that are requirements. */
const REQUIREMENT_TYPE = 'CALMREQU';

/** What two passes over the same pages must agree on: which items, and when each last changed. */
const fingerprint = (items: readonly WorkItem[]) =>
  items
    .map((item) => `${item.id} ${item.changedAt}`)
    .sort()
    .join('\n');

export class CloudAlmWorkItems implements WorkItemPort {
  private readonly clients: CalmClients;
  private readonly pageSize: number;
  readonly writer?: WorkItemWriter;

  /**
   * @param clients The connection to the tenant.
   * @param options `pageSize` exists for tests; Cloud ALM is asked for `PAGE_SIZE` rows.
   */
  constructor(clients: CalmClients, options: { pageSize?: number } = {}) {
    this.clients = clients;
    this.pageSize = options.pageSize ?? PAGE_SIZE;
    // ECF writes only where the connection was opened for creating and for changing.
    if (clients.writeEnabled && clients.updateEnabled) this.writer = new CloudAlmWriter(clients);
  }

  /**
   * A task of Cloud ALM's type for requirements is a requirement; every feature is a feature.
   * The other task types do not drive runs yet (requirement CALM-05).
   */
  objectOf(kind: WorkItemKind, type: string): WorkItemObject | undefined {
    if (kind === 'feature') return 'feature';
    return type === REQUIREMENT_TYPE ? 'requirement' : undefined;
  }

  readDetail(ref: WorkItemRef): Promise<WorkItemDetail | undefined> {
    return ref.kind === 'task'
      ? readTaskDetail(this.clients, ref, taskFromCloudAlm)
      : readFeatureDetail(this.clients, ref, featureFromCloudAlm);
  }

  readDocument(id: string): Promise<KnowledgeDocument | undefined> {
    return readKnowledgeDocument(this.clients, id);
  }

  private async feature(id: string): Promise<LinkedFeature | undefined> {
    if (!isGuid(id)) return undefined;
    try {
      return linkedFeature(await this.clients.getOData('features', 'Features', id));
    } catch (error) {
      if (error instanceof ApiError && (error.status === 404 || error.status === 403)) {
        return undefined;
      }
      throw error;
    }
  }

  async featuresOf(task: WorkItemRef): Promise<readonly LinkedFeature[]> {
    if (task.kind !== 'task' || !isGuid(task.id)) return [];
    const rows = await this.clients.getRest('tasks', `/tasks/${task.id}/featureAssignments`);
    if (!Array.isArray(rows)) {
      throw new UnexpectedResponseError('Cloud ALM did not return the features of a task');
    }
    const features: LinkedFeature[] = [];
    for (const row of rows as CloudAlmRecord[]) {
      const found =
        typeof row?.featureId === 'string' ? await this.feature(row.featureId) : undefined;
      if (found) features.push(found);
    }
    return features;
  }

  async featureMarked(marker: string): Promise<LinkedFeature | undefined> {
    const page = (await this.clients.listOData('features', 'ExternalReferences', {
      filter: `id eq ${odataString(marker)}`,
    })) as ODataCollection<unknown> | undefined;
    if (!Array.isArray(page?.value)) {
      throw new UnexpectedResponseError('Cloud ALM did not return a list of external references');
    }
    for (const row of page.value as CloudAlmRecord[]) {
      const found =
        typeof row?.parent_uuid === 'string' ? await this.feature(row.parent_uuid) : undefined;
      if (found) return found;
    }
    return undefined;
  }

  async transportsOf(feature: WorkItemRef): Promise<readonly FeatureTransport[]> {
    if (feature.kind !== 'feature' || !isGuid(feature.id)) return [];
    const found = new Map<string, FeatureTransport>();
    // Two lists of the feature: what the system assigned, and what a person added by hand.
    for (const [set, origin] of [
      ['Transports', 'assigned'],
      ['TransportReferences', 'reference'],
    ] as const) {
      const page = (await this.clients.listOData('features', set, {
        filter: `parent_uuid eq ${odataString(feature.id)}`,
      })) as ODataCollection<unknown> | undefined;
      if (!Array.isArray(page?.value)) {
        throw new UnexpectedResponseError('Cloud ALM did not return the transports of a feature');
      }
      for (const row of page.value as CloudAlmRecord[]) {
        const id = typeof row?.id === 'string' ? row.id.trim().toUpperCase() : '';
        // What is no number of a request is not asked of a system.
        if (/^[A-Z0-9]{3}K\d{6}$/.test(id) && !found.has(id)) found.set(id, { id, origin });
      }
    }
    return [...found.values()];
  }

  async tasksOf(feature: WorkItemRef): Promise<readonly { ref: WorkItemRef; type: string }[]> {
    if (feature.kind !== 'feature' || !isGuid(feature.id)) return [];
    const page = (await this.clients.listOData('features', 'TaskAssignments', {
      filter: `parent_uuid eq ${odataString(feature.id)}`,
    })) as ODataCollection<unknown> | undefined;
    if (!Array.isArray(page?.value)) {
      throw new UnexpectedResponseError('Cloud ALM did not return the tasks of a feature');
    }
    const tasks = new Map<string, { ref: WorkItemRef; type: string }>();
    for (const row of page.value as CloudAlmRecord[]) {
      // The key of an assignment is the id of the task.
      const id = typeof row?.uuid === 'string' ? row.uuid : '';
      if (isGuid(id)) {
        tasks.set(id, {
          ref: { kind: 'task', id },
          type: typeof row.type === 'string' ? row.type : '',
        });
      }
    }
    return [...tasks.values()];
  }

  async findProject(projectId: string): Promise<WorkItemProject | undefined> {
    if (!isGuid(projectId)) return undefined;
    try {
      const project = (await this.clients.getRest('projects', `/projects/${projectId}`)) as {
        id?: unknown;
        name?: unknown;
      };
      if (project?.id !== projectId) return undefined;
      return { id: projectId, name: typeof project.name === 'string' ? project.name : projectId };
    } catch (error) {
      // Not there, or not shown to the technical user: for ECF both mean it cannot be connected.
      if (error instanceof ApiError && (error.status === 404 || error.status === 403)) {
        return undefined;
      }
      throw error;
    }
  }

  async teamOf(projectId: string): Promise<readonly string[]> {
    if (!isGuid(projectId)) throw new TypeError('A project is named by its id.');
    const list = (value: unknown): Record<string, unknown>[] => {
      const rows = Array.isArray(value) ? value : (value as { value?: unknown } | null)?.value;
      return Array.isArray(rows)
        ? rows.filter((row) => row !== null && typeof row === 'object')
        : [];
    };
    const people = new Set<string>();
    // A project has teams, a team has roles, and a role names its members.
    for (const team of list(
      await this.clients.getRest('projects', `/projects/${projectId}/teams`),
    )) {
      if (typeof team.id !== 'string' || !isGuid(team.id)) continue;
      for (const role of list(await this.clients.getRest('projects', `/teams/${team.id}/roles`))) {
        for (const member of list(role.members)) {
          // The address; where a tenant gives none, the name of the user when it is one.
          const address = [member.userEmail, member.userId].find(
            (value): value is string =>
              typeof value === 'string' && /^[^@\s]+@[^@\s]+$/.test(value.trim()),
          );
          if (address !== undefined) people.add(address.trim().toLowerCase());
        }
      }
    }
    return [...people].sort();
  }

  async readChanged(
    kind: WorkItemKind,
    projectId: string,
    since?: string,
  ): Promise<ChangedWorkItems> {
    // Both values become part of a request; neither may carry anything but what it claims to be.
    if (!isGuid(projectId)) throw new TypeError(`not a project id of Cloud ALM: "${projectId}"`);
    if (since !== undefined && !isTimestamp(since)) {
      throw new TypeError(`not a change time: "${since}"`);
    }
    const readPages = () =>
      kind === 'task' ? this.readTasks(projectId, since) : this.readFeatures(projectId, since);

    // One request is one moment in Cloud ALM. Several requests are not: between them a work item
    // can change, appear or disappear, and rows then move between pages, so that one is returned
    // twice and another not at all. Cloud ALM offers no snapshot and, for tasks, no sort order.
    // Two passes that return the same items with the same change times were not disturbed.
    let pass = await readPages();
    if (pass.pages <= 1) return { items: pass.items, complete: true };
    for (let attempt = 1; attempt < MAX_PASSES; attempt++) {
      const next = await readPages();
      if (fingerprint(next.items) === fingerprint(pass.items)) {
        return { items: next.items, complete: true };
      }
      pass = next;
    }
    return { items: pass.items, complete: false };
  }

  private async readPaged(
    readPage: (offset: number) => Promise<unknown[]>,
    convert: (record: unknown) => WorkItem,
    projectId: string,
  ): Promise<{ items: WorkItem[]; pages: number }> {
    const byId = new Map<string, WorkItem>();
    let pages = 0;
    for (let offset = 0; ; offset += this.pageSize) {
      const rows = await readPage(offset);
      pages += 1;
      for (const row of rows) {
        const item = convert(row);
        if (item.projectId !== projectId) {
          throw new UnexpectedResponseError(
            `Cloud ALM returned ${item.kind} ${item.id} of another project than the one asked for`,
          );
        }
        byId.set(item.id, item);
      }
      if (rows.length < this.pageSize) break;
    }
    return { items: [...byId.values()], pages };
  }

  private readTasks(projectId: string, since: string | undefined) {
    const filter =
      since === undefined ? '' : `&lastChangedTimestamp=${encodeURIComponent(`gt:${since}`)}`;
    return this.readPaged(
      async (offset) => {
        const rows = await this.clients.getRest(
          'tasks',
          '/tasks',
          `?projectId=${projectId}${filter}&limit=${this.pageSize}&offset=${offset}`,
        );
        if (!Array.isArray(rows)) {
          throw new UnexpectedResponseError('Cloud ALM did not return a list of tasks');
        }
        return rows;
      },
      taskFromCloudAlm,
      projectId,
    );
  }

  private readFeatures(projectId: string, since: string | undefined) {
    const filter = `projectId eq ${projectId}${since === undefined ? '' : ` and modifiedAt gt ${since}`}`;
    return this.readPaged(
      async (offset) => {
        const page = (await this.clients.listOData('features', 'Features', {
          filter,
          select: FEATURE_SELECT,
          // A fixed order, so that pages do not overlap by themselves.
          orderby: 'modifiedAt asc,uuid asc',
          top: this.pageSize,
          skip: offset,
        })) as ODataCollection<unknown> | undefined;
        if (!Array.isArray(page?.value)) {
          throw new UnexpectedResponseError('Cloud ALM did not return a list of features');
        }
        return page.value;
      },
      featureFromCloudAlm,
      projectId,
    );
  }
}
