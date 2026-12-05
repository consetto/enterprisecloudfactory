import {
  compareTimestamps,
  type KnowledgeDocument,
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

  /** What only a read of one item returns, by work item id. */
  details = new Map<string, Partial<Omit<WorkItemDetail, 'item'>>>();
  /** Everything written, in order. */
  written: { what: string; workItem: string; value: string; id?: string }[] = [];
  comments = new Map<string, { id: string; workItem: string; text: string }>();
  links = new Map<string, WebLink[]>();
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
    return { items, complete: this.complete };
  }
}
