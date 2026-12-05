import type { WorkItemObject } from '../templates/model.ts';
import type { WorkItem, WorkItemKind, WorkItemRef } from './work-item.ts';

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

/** A document linked to a work item, as far as its text can be read. */
export interface LinkedDocument {
  readonly id: string;
  readonly displayId: string;
  readonly title: string;
  /** The type of the document as the system names it, where it has one. */
  readonly type: string | null;
  /** The plain text of the document. */
  readonly text: string;
  /** Images in the document. The interface does not return them, so nobody has read them. */
  readonly images: number;
}

/** A document that a template names as project knowledge (AI-07). */
export interface KnowledgeDocument extends LinkedDocument {
  /** When it was last changed, as the system writes it; nothing when the system does not say. */
  readonly changedAt: string | null;
  /** Characters at the end that were left out because the document is too long. */
  readonly cut: number;
}

/** A work item related to another one. Its title is known to ECF where ECF has read it. */
export interface RelatedWorkItem {
  readonly relation: 'child' | 'parent' | 'peer' | 'predecessor' | 'successor';
  readonly ref: WorkItemRef;
}

/** A link from a work item to the web. ECF passes on name and address and opens nothing. */
export interface WebLink {
  readonly name: string;
  readonly url: string;
}

/** One work item with what only a read of this one item returns, and what is linked to it. */
export interface WorkItemDetail {
  readonly item: WorkItem;
  readonly title: string;
  /** The plain text of the description. */
  readonly description: string;
  /** Images in the description, which nobody has read. */
  readonly images: number;
  readonly documents: readonly LinkedDocument[];
  readonly related: readonly RelatedWorkItem[];
  readonly links: readonly WebLink[];
  /** What could not be read, in words for people (NFR-18). */
  readonly notRead: readonly string[];
}

/**
 * The part of the port that writes (requirement CALM-07). Every method looks for its effect
 * before it writes, so that calling it again does nothing twice (CALM-11), and none of them
 * touches what people wrote (VIS-15).
 */
export interface WorkItemWriter {
  /**
   * Writes a comment, or changes the one with the given id in place.
   *
   * @param html Rich text built by ECF; see `escapeHtml`.
   * @returns The id of the comment.
   */
  putComment(ref: WorkItemRef, html: string, commentId?: string): Promise<string>;

  /** The id of the comment of this work item that contains a text, or nothing. */
  findComment(ref: WorkItemRef, containing: string): Promise<string | undefined>;

  /** Adds a link to the web under a name, unless the work item has one with this address. */
  ensureLink(ref: WorkItemRef, link: WebLink): Promise<void>;

  /**
   * Adds a tag and keeps all others.
   *
   * @returns Whether the work item has the tag afterwards. The system may drop a tag silently.
   */
  ensureTag(ref: WorkItemRef, tag: string): Promise<boolean>;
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

  /**
   * One work item with its description and what is linked to it, read now. Nothing when the
   * system has no such work item.
   */
  readDetail(ref: WorkItemRef): Promise<WorkItemDetail | undefined>;

  /**
   * One document of the system by its id, read now, with when it was last changed. Nothing when
   * the system has no such document or does not show it.
   */
  readDocument(id: string): Promise<KnowledgeDocument | undefined>;

  /** The writing part. Missing when ECF is not allowed to write to the system. */
  readonly writer?: WorkItemWriter;
}
