import {
  compareTimestamps,
  type FeatureTransport,
  type KnowledgeDocument,
  type LinkedFeature,
  type NewFeature,
  type PortFailure,
  type WebLink,
  type WorkItem,
  type WorkItemDetail,
  type WorkItemKind,
  type WorkItemObject,
  type WorkItemPort,
  type WorkItemProject,
  type WorkItemRef,
  type WorkItemWriter,
} from '@ecf/core';

/** A work item system in memory: what a test puts in is what a read returns. */
export class FakeWorkItems implements WorkItemPort {
  projects = new Map<string, WorkItemProject>();
  items = new Map<string, WorkItem>();
  complete = true;
  failure: Error | undefined;
  /** Runs while a read is on its way, to let something else happen in between. */
  meanwhile: (() => Promise<void>) | undefined;
  asked: { kind: WorkItemKind; projectId: string; since: string | undefined }[] = [];

  put(item: WorkItem) {
    this.items.set(item.id, item);
  }

  objectOf(kind: WorkItemKind, type: string): WorkItemObject | undefined {
    if (kind === 'feature') return 'feature';
    return type === 'CALMREQU' ? 'requirement' : undefined;
  }

  withdrawn(_kind: WorkItemKind, fields: WorkItem['fields']): string | undefined {
    return fields.obsolete === true ? 'it is marked as obsolete' : undefined;
  }

  /** The features of the system, with the tasks each is linked to and the marker ECF gave it. */
  features = new Map<
    string,
    LinkedFeature & {
      tasks: string[];
      marker: string | null;
      links: WebLink[];
      created?: NewFeature;
    }
  >();
  /** Makes the system refuse the status that says a feature is being implemented. */
  statusRefusal: string | undefined;

  async featuresOf(task: WorkItemRef): Promise<LinkedFeature[]> {
    return [...this.features.values()].filter((feature) => feature.tasks.includes(task.id));
  }

  /** The transport requests each feature names. */
  transports = new Map<string, FeatureTransport[]>();

  async transportsOf(feature: WorkItemRef): Promise<readonly FeatureTransport[]> {
    if (this.failure) throw this.failure;
    return this.transports.get(feature.id) ?? [];
  }

  async tasksOf(feature: WorkItemRef) {
    if (this.failure) throw this.failure;
    return [...this.features.values()]
      .filter((entry) => entry.id === feature.id)
      .flatMap((entry) => entry.tasks)
      .map((id) => ({
        ref: { kind: 'task', id } as WorkItemRef,
        type: this.items.get(id)?.type ?? 'CALMREQU',
      }));
  }

  async featureMarked(marker: string): Promise<LinkedFeature | undefined> {
    return [...this.features.values()].find((feature) => feature.marker === marker);
  }

  /** What only a read of one item returns, by work item id. */
  details = new Map<string, Partial<Omit<WorkItemDetail, 'item'>>>();
  /** Everything written, in order. */
  written: { what: string; workItem: string; value: string; id?: string }[] = [];
  comments = new Map<string, { id: string; workItem: string; text: string }>();
  links = new Map<string, WebLink[]>();
  /** The external references of features. */
  references = new Map<string, string[]>();
  /** Makes the next write fail, once. */
  writeFailure: Error | undefined;
  /** Set to undefined to play an installation that may not write. */
  writer: WorkItemWriter | undefined = {
    putComment: async (ref, html, commentId) => {
      this.failOnce();
      const id =
        commentId ?? `00000000-0000-4000-8000-${String(this.comments.size + 1).padStart(12, '0')}`;
      this.comments.set(id, { id, workItem: ref.id, text: html });
      this.written.push({
        what: commentId ? 'comment changed' : 'comment',
        workItem: ref.id,
        value: html,
        id,
      });
      return id;
    },
    createFeature: async (feature) => {
      this.failOnce();
      const number = this.features.size + 1;
      const created = {
        id: `00000000-0000-4000-9000-${String(number).padStart(12, '0')}`,
        displayId: `6-${number}`,
        title: feature.title,
        status: 'CREATED',
        tasks: [],
        marker: feature.marker,
        links: [...feature.links],
        created: feature,
      };
      this.features.set(created.id, created);
      this.written.push({ what: 'feature', workItem: created.id, value: feature.title });
      return created;
    },
    assignFeature: async (task, featureId) => {
      this.failOnce();
      const feature = this.features.get(featureId);
      if (!feature) throw new Error(`There is no feature ${featureId}.`);
      if (feature.tasks.includes(task.id)) return;
      feature.tasks.push(task.id);
      this.written.push({ what: 'feature assigned', workItem: task.id, value: featureId });
    },
    implementationStatus: 'IN_REALIZATION',
    startImplementation: async (featureId) => {
      const feature = this.features.get(featureId);
      if (!feature) throw new Error(`There is no feature ${featureId}.`);
      if (feature.status !== 'CREATED' && feature.status !== 'NOT_PLANNED') return 'already';
      if (this.statusRefusal !== undefined) return { refused: this.statusRefusal };
      this.features.set(featureId, { ...feature, status: 'IN_REALIZATION' });
      this.written.push({ what: 'feature status', workItem: featureId, value: 'IN_REALIZATION' });
      return 'set';
    },
    findComment: async (ref, containing) =>
      [...this.comments.values()].find(
        (comment) => comment.workItem === ref.id && comment.text.includes(containing),
      )?.id,
    ensureLink: async (ref, link) => {
      this.failOnce();
      const links = this.links.get(ref.id) ?? [];
      if (links.some((each) => each.url === link.url)) return;
      this.links.set(ref.id, [...links, link]);
      this.written.push({ what: 'link', workItem: ref.id, value: `${link.name} ${link.url}` });
    },
    ensureReference: async (featureId, reference) => {
      this.failOnce();
      if (this.references.get(featureId)?.includes(reference)) return;
      this.references.set(featureId, [...(this.references.get(featureId) ?? []), reference]);
      this.written.push({ what: 'reference', workItem: featureId, value: reference });
    },
    ensureTag: async (ref, tag) => {
      this.failOnce();
      const item = this.items.get(ref.id);
      if (!item) return false;
      const tags = Array.isArray(item.fields.tags) ? item.fields.tags : [];
      if (tags.includes(tag)) return true;
      // As in Cloud ALM: the tags change, the change time does not.
      this.items.set(ref.id, { ...item, fields: { ...item.fields, tags: [...tags, tag] } });
      this.written.push({ what: 'tag', workItem: ref.id, value: tag });
      return true;
    },
  };

  private failOnce(): void {
    const failure = this.writeFailure;
    this.writeFailure = undefined;
    if (failure) throw failure;
  }

  /** The documents a template can name as project knowledge, by id. */
  documents = new Map<string, KnowledgeDocument>();

  async readDocument(id: string): Promise<KnowledgeDocument | undefined> {
    return this.documents.get(id);
  }

  async readDetail(ref: WorkItemRef): Promise<WorkItemDetail | undefined> {
    const item = this.items.get(ref.id);
    if (!item || item.kind !== ref.kind) return undefined;
    return {
      item,
      title: typeof item.fields.title === 'string' ? item.fields.title : '',
      description: '',
      images: 0,
      documents: [],
      related: [],
      links: this.links.get(ref.id) ?? [],
      notRead: [],
      ...this.details.get(ref.id),
    };
  }

  async findProject(projectId: string) {
    return this.projects.get(projectId);
  }

  async listProjects() {
    if (this.failure) throw this.failure;
    return [...this.projects.values()].sort((a, b) => a.name.localeCompare(b.name, 'en'));
  }

  /** The team of each project, as the system would give it. */
  teams = new Map<string, string[]>();
  /** Makes the reading of teams fail. */
  teamFailure: Error | undefined;

  async teamOf(projectId: string) {
    if (this.teamFailure) throw this.teamFailure;
    return [...new Set((this.teams.get(projectId) ?? []).map((person) => person.toLowerCase()))];
  }

  async readChanged(kind: WorkItemKind, projectId: string, since?: string) {
    this.asked.push({ kind, projectId, since });
    if (this.failure) throw this.failure;
    const items = [...this.items.values()].filter(
      (item) =>
        item.kind === kind &&
        item.projectId === projectId &&
        (since === undefined || compareTimestamps(item.changedAt, since) > 0),
    );
    const meanwhile = this.meanwhile;
    this.meanwhile = undefined;
    await meanwhile?.();
    return {
      items,
      complete: this.complete,
      ...(this.unreadable.length > 0 ? { unreadable: this.unreadable } : {}),
    };
  }

  /** Work items the system returns and the adapter cannot read: what a read says of them. */
  unreadable: string[] = [];
  /** What the adapter knows of an error, where a test plays one that it knows. */
  explain: ((error: unknown) => PortFailure | undefined) | undefined;

  failureOf(error: unknown): PortFailure | undefined {
    return this.explain?.(error);
  }
}
