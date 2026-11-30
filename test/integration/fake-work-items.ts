import {
  compareTimestamps,
  type WorkItem,
  type WorkItemKind,
  type WorkItemObject,
  type WorkItemPort,
  type WorkItemProject,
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
