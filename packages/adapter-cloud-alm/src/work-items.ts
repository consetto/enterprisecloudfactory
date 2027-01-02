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
  type PortFailure,
  type WorkItem,
  type WorkItemDetail,
  type WorkItemFields,
  type WorkItemKind,
  type WorkItemObject,
  type WorkItemPort,
  type WorkItemProject,
  type WorkItemRef,
  type WorkItemWriter,
} from '@ecf/core';
import { readFeatureDetail, readKnowledgeDocument, readTaskDetail } from './detail.ts';
import { cloudAlmFailure, refusesKey } from './failure.ts';
import { CloudAlmWriter, linkedFeature } from './writer.ts';

/** Rows asked for per request. */
export const PAGE_SIZE = 500;

/** How often a read of several pages is repeated to get two passes that agree. */
const MAX_PASSES = 3;

/**
 * A page with fewer rows than this is the last one. Cloud ALM may give fewer rows than ECF
 * asks for, so a page that is not full says nothing by itself; no interface cuts its pages
 * this short, and the read of a minute, which brings a few rows, needs no second request.
 */
const SHORT_PAGE = 50;

/** More pages than this are no list any more: the interface does not move on. */
const MAX_PAGES = 400;

/** How many records that could not be read one answer names. */
const MAX_UNREADABLE = 20;

/** One page of a list, and whether the interface said that more follows. */
interface Page {
  readonly rows: readonly unknown[];
  readonly more: boolean;
}

/** Whether a page of an OData list says that it is not the whole list. */
const hasNext = (page: ODataCollection<unknown> | undefined): boolean =>
  typeof page?.['@odata.nextLink'] === 'string' || typeof page?.['@nextLink'] === 'string';

/**
 * The rows of a list ECF reads in one request. A list that Cloud ALM gives only a part of is
 * refused: what ECF does with these lists is wrong with a part of them.
 */
function wholeList(page: ODataCollection<unknown> | undefined, what: string): CloudAlmRecord[] {
  if (!Array.isArray(page?.value)) {
    throw new UnexpectedResponseError(`Cloud ALM did not return ${what}`);
  }
  if (hasNext(page)) {
    throw new UnexpectedResponseError(`Cloud ALM returned only a part of ${what}`);
  }
  return page.value as CloudAlmRecord[];
}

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

  withdrawn(kind: WorkItemKind, fields: WorkItemFields): string | undefined {
    if (fields.obsolete === true) return 'it is marked as obsolete';
    if (kind === 'task' && fields.status === 'CIPREQUNO') return 'its status is "Not Relevant"';
    if ((kind === 'feature' ? fields.status : fields.subStatus) === 'NOT_PLANNED') {
      return 'its status is "Not Planned"';
    }
    return undefined;
  }

  failureOf(error: unknown): PortFailure | undefined {
    return cloudAlmFailure(error);
  }

  async keyRefused(): Promise<string | undefined> {
    try {
      await this.clients.getRest('projects', '/projects');
      return undefined;
    } catch (error) {
      if (refusesKey(error)) return cloudAlmFailure(error)?.text;
      throw error;
    }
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
    for (const row of wholeList(page, 'a list of external references')) {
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
      for (const row of wholeList(page, 'the transports of a feature')) {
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
    const tasks = new Map<string, { ref: WorkItemRef; type: string }>();
    for (const row of wholeList(page, 'the tasks of a feature')) {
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

  async listProjects(): Promise<readonly WorkItemProject[]> {
    // The interface gives its projects as one list, without pages.
    const rows = await this.clients.getRest('projects', '/projects');
    if (!Array.isArray(rows)) {
      throw new UnexpectedResponseError('Cloud ALM did not return a list of projects');
    }
    const projects = new Map<string, WorkItemProject>();
    for (const row of rows as (CloudAlmRecord | null)[]) {
      // What has no id of a project could not be connected: it is left out.
      const id = typeof row?.id === 'string' ? row.id : '';
      if (!isGuid(id)) continue;
      const name = typeof row?.name === 'string' ? row.name.trim() : '';
      projects.set(id, { id, name: name === '' ? id : name });
    }
    return [...projects.values()].sort(
      (a, b) => a.name.localeCompare(b.name, 'en') || a.id.localeCompare(b.id),
    );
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
    // A record that cannot be read is left out and named, and the others are given.
    const answer = (read: typeof pass, complete: boolean): ChangedWorkItems => ({
      items: read.items,
      complete,
      ...(read.unreadable.length > 0 ? { unreadable: read.unreadable } : {}),
    });
    if (pass.pages <= 1) return answer(pass, true);
    for (let attempt = 1; attempt < MAX_PASSES; attempt++) {
      const next = await readPages();
      if (fingerprint(next.items) === fingerprint(pass.items)) return answer(next, true);
      pass = next;
    }
    return answer(pass, false);
  }

  /**
   * Reads a list page by page. The next page starts behind the rows that came, however many
   * ECF asked for, and the list ends with a page that is empty or short.
   *
   * @returns `pages`: the requests made. More than one is more than one moment.
   */
  private async readPaged(
    readPage: (offset: number) => Promise<Page>,
    convert: (record: unknown) => WorkItem,
    projectId: string,
  ): Promise<{ items: WorkItem[]; pages: number; unreadable: string[] }> {
    const byId = new Map<string, WorkItem>();
    const unreadable = new Set<string>();
    const short = Math.min(SHORT_PAGE, this.pageSize);
    let pages = 0;
    for (let offset = 0; ; ) {
      if (pages === MAX_PAGES) {
        throw new UnexpectedResponseError(
          `Cloud ALM did not end a list after ${MAX_PAGES} pages and ${offset} rows`,
        );
      }
      const { rows, more } = await readPage(offset);
      pages += 1;
      const known = byId.size + unreadable.size;
      for (const row of rows) {
        let item: WorkItem;
        try {
          item = convert(row);
        } catch (error) {
          // One record in a form ECF does not know must not keep the others of its project
          // from being read. What it says is its key and the name of a field, no content.
          if (!(error instanceof UnexpectedResponseError)) throw error;
          unreadable.add(error.message);
          continue;
        }
        if (item.projectId !== projectId) {
          throw new UnexpectedResponseError(
            `Cloud ALM returned ${item.kind} ${item.id} of another project than the one asked for`,
          );
        }
        byId.set(item.id, item);
      }
      if (rows.length === 0) break;
      if (!more && rows.length < short) break;
      // A page behind the first that brings nothing new: the interface does not look at where
      // ECF asked it to start, and would be asked for ever.
      if (offset > 0 && byId.size + unreadable.size === known) {
        throw new UnexpectedResponseError(
          'Cloud ALM returned a page of a list that holds nothing the pages before did not hold',
        );
      }
      offset += rows.length;
    }
    return {
      items: [...byId.values()],
      pages,
      unreadable: [...unreadable].sort().slice(0, MAX_UNREADABLE),
    };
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
        return { rows, more: false };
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
        return { rows: page.value, more: hasNext(page) };
      },
      featureFromCloudAlm,
      projectId,
    );
  }
}
