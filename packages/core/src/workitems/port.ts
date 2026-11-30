import type { WorkItemObject } from '../templates/model.ts';
import type { WorkItem, WorkItemKind } from './work-item.ts';

/** A project of the work item system, as far as ECF needs it to connect one. */
export interface WorkItemProject {
  readonly id: string;
  readonly name: string;
}

/** The answer to a read of changed work items. */
export interface ChangedWorkItems {
  readonly items: readonly WorkItem[];
  /**
   * Whether the items are everything that matched at one moment. When the system had to be asked
   * in several requests and their answers did not agree, they are not: the reader then processes
   * what it got and asks again from the same point.
   */
  readonly complete: boolean;
}

/**
 * The port through which ECF reads work items (architecture, section 5.2). It knows projects and
 * work items, and nothing of runs.
 */
export interface WorkItemPort {
  /** The project with this id, or nothing when the system has none or does not show it. */
  findProject(projectId: string): Promise<WorkItemProject | undefined>;

  /**
   * The work items of one kind in a project that changed after a point in time.
   *
   * @param since A change time as the system writes it. Without it, all work items of the kind.
   */
  readChanged(kind: WorkItemKind, projectId: string, since?: string): Promise<ChangedWorkItems>;

  /**
   * What a work item is in the words of process templates: a requirement, a feature. Nothing for
   * a work item of a type that cannot drive a run.
   *
   * @param type The type as the system names it, as stored with the work item.
   */
  objectOf(kind: WorkItemKind, type: string): WorkItemObject | undefined;
}
