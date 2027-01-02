import type { WorkItemObject } from '../templates/model.ts';
import type { WorkItem, WorkItemFields, WorkItemKind, WorkItemRef } from './work-item.ts';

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
  /**
   * Work items the system returned in a form that cannot be read, each as one line with its
   * key and the reason, without anything the work item says. They are not among the items.
   * The reader stores the others, asks again from the same point, and names these.
   */
  readonly unreadable?: readonly string[];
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

/** A feature as far as ECF needs it to work with one for a requirement (SOL-06). */
export interface LinkedFeature {
  readonly id: string;
  readonly displayId: string;
  readonly title: string;
  /** The status as the system returns it. */
  readonly status: string;
}

/** What ECF writes into a feature it creates. */
export interface NewFeature {
  readonly projectId: string;
  readonly title: string;
  /** Rich text built by ECF; see `escapeHtml`. */
  readonly description: string;
  /** Taken over from the requirement where it has them. */
  readonly priority: number | null;
  readonly release: string | null;
  readonly scope: string | null;
  /**
   * An identifier ECF chooses and finds the feature by later, so that the same feature is never
   * created twice for the same requirement.
   */
  readonly marker: string;
  readonly links: readonly WebLink[];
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
  /** Adds an external reference to a feature, unless it has it: an id other programs can read. */
  ensureReference(featureId: string, reference: string): Promise<void>;
  /** Creates a feature. The caller has looked for one with the same marker before. */
  createFeature(feature: NewFeature): Promise<LinkedFeature>;
  /** Links a feature to a task, unless it is linked already. */
  assignFeature(task: WorkItemRef, featureId: string): Promise<void>;
  /**
   * Sets a feature to the status that says it is being implemented, when it is in a status
   * before that. A feature that is there or further is left as it is.
   *
   * @returns `set`, `already`, or why the system refused, in its words.
   */
  startImplementation(featureId: string): Promise<'set' | 'already' | { refused: string }>;

  /**
   * The status `startImplementation` sets, as a read of the feature gives it in the field
   * `status`. ECF notes it before the write, so that the reader takes the change for ECF's own.
   */
  readonly implementationStatus?: string;

  /**
   * Adds a tag and keeps all others.
   *
   * @returns Whether the work item has the tag afterwards. The system may drop a tag silently.
   */
  ensureTag(ref: WorkItemRef, tag: string): Promise<boolean>;
}

/** Why a request to the work item system failed, for the people who run the installation. */
export interface PortFailure {
  /** What happened and what to do about it, in one line, without anything a work item says. */
  readonly text: string;
  /**
   * Whether the failure is about the connection as a whole: the address, the sign-in, the
   * system not answering. Another project would meet it as well.
   */
  readonly general: boolean;
}

/** A transport request of an SAP system that a feature names. */
export interface FeatureTransport {
  /** The number of the request, as the system writes it, in capitals. */
  readonly id: string;
  /**
   * `assigned`: the system assigned it to the feature. `reference`: a person added it to the
   * feature by hand.
   */
  readonly origin: 'assigned' | 'reference';
}

/**
 * The port through which ECF reads work items (architecture, section 5.2). It knows projects and
 * work items, and nothing of runs.
 */
export interface WorkItemPort {
  /** The project with this id, or nothing when the system has none or does not show it. */
  findProject(projectId: string): Promise<WorkItemProject | undefined>;

  /**
   * The projects the system shows to ECF, by name: what a person chooses from when a project
   * is connected. None when it shows none.
   *
   * @throws When the system does not answer: no project is not the answer then.
   */
  listProjects(): Promise<readonly WorkItemProject[]>;

  /**
   * The people of the team of a project, whatever their role in it: their email addresses in
   * lower case, each once. ECF lets these people see the project (NFR-01, D30).
   *
   * @throws When the system does not answer or does not show the team: nobody is not the answer.
   */
  teamOf(projectId: string): Promise<readonly string[]>;

  /**
   * The work items of one kind in a project that changed after a point in time.
   *
   * @param since A change time as the system writes it. Without it, all work items of the kind.
   */
  readChanged(kind: WorkItemKind, projectId: string, since?: string): Promise<ChangedWorkItems>;

  /**
   * What an error of this port means, where the adapter knows more than the error says by
   * itself. Without it, an error is shown by its name and its message.
   */
  failureOf?(error: unknown): PortFailure | undefined;

  /**
   * Why the system does not take the key of ECF, or nothing when it does (RUN-16).
   *
   * @throws When it could not be told, as when the system does not answer.
   */
  keyRefused?(): Promise<string | undefined>;

  /**
   * What a work item is in the words of process templates: a requirement, a feature. Nothing for
   * a work item of a type that cannot drive a run.
   *
   * @param type The type as the system names it, as stored with the work item.
   */
  objectOf(kind: WorkItemKind, type: string): WorkItemObject | undefined;

  /**
   * Why a work item in this state is withdrawn, as the end of a sentence such as "it is marked
   * as obsolete", or nothing when it is not (RUN-14).
   */
  withdrawn?(kind: WorkItemKind, fields: WorkItemFields): string | undefined;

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

  /**
   * The features linked to a task directly. A feature that is linked to a requirement through a
   * user story of it is not among them: ECF does not follow that path yet.
   */
  featuresOf(task: WorkItemRef): Promise<readonly LinkedFeature[]>;
  /** The feature ECF created under this marker, or nothing. */
  featureMarked(marker: string): Promise<LinkedFeature | undefined>;
  /**
   * The transport requests a feature names, each once: those assigned to it and those added by
   * hand (COD-18). The work item system gives their numbers only; what they hold, the SAP
   * system says (D27).
   *
   * @throws When the system does not answer: no request is not the answer then.
   */
  transportsOf(feature: WorkItemRef): Promise<readonly FeatureTransport[]>;
  /**
   * The tasks a feature is linked to, each with its type as the system names it: its
   * requirements among them, which say what the feature is to do (COD-18).
   *
   * @throws When the system does not answer.
   */
  tasksOf(feature: WorkItemRef): Promise<readonly { ref: WorkItemRef; type: string }[]>;
  /** The writing part. Missing when ECF is not allowed to write to the system. */
  readonly writer?: WorkItemWriter;
}
