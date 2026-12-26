/**
 * One work item of Cloud ALM with what only a read of this one item returns, and what is linked
 * to it: its documents, the tasks related to it, its links to the web.
 *
 * Rich text is turned into plain text here. What cannot be read is said, never left out in
 * silence (requirement NFR-18): images, which the interface does not return, and text beyond the
 * limits below.
 */
import { ApiError, type CalmClients, isGuid, UnexpectedResponseError } from '@consetto/calm-client';
import {
  cutText,
  type KnowledgeDocument,
  type LinkedDocument,
  type RelatedWorkItem,
  textOfHtml,
  type WebLink,
  type WorkItem,
  type WorkItemDetail,
  type WorkItemRef,
} from '@ecf/core';

/** How many linked documents are read, and how much text of each and of all. */
export const MAX_DOCUMENTS = 10;
export const MAX_DOCUMENT_CHARACTERS = 20_000;
export const MAX_DESCRIPTION_CHARACTERS = 30_000;
/** How much text of a document that is project knowledge is read. */
export const MAX_KNOWLEDGE_CHARACTERS = 60_000;

/** The codes of Cloud ALM for what a related task is to the task asked about. */
const RELATIONS: Record<string, RelatedWorkItem['relation']> = {
  '0': 'child',
  '10': 'parent',
  '1': 'peer',
  '2': 'predecessor',
  '12': 'successor',
};

type CloudAlmRecord = Record<string, unknown>;

const gone = (error: unknown) =>
  error instanceof ApiError && (error.status === 404 || error.status === 403);

const listOf = (rows: unknown, what: string): CloudAlmRecord[] => {
  if (!Array.isArray(rows)) throw new UnexpectedResponseError(`Cloud ALM did not return ${what}`);
  return rows.filter((row): row is CloudAlmRecord => typeof row === 'object' && row !== null);
};

const text = (value: unknown) => (typeof value === 'string' ? value : '');

/** Whether a text is an address of the web: `http` or `https`, and nothing else. */
function isWebAddress(value: string): boolean {
  try {
    return ['http:', 'https:'].includes(new URL(value).protocol);
  } catch {
    return false;
  }
}

/** What to say of HTML that was longer than ECF reads. */
const tooLong = (unread: number, where: string) =>
  `the end of ${where}: its HTML is longer than ECF reads, by ${unread} characters`;

const images = (count: number, where: string) =>
  `${count} ${count === 1 ? 'image' : 'images'} in ${where}: the interface of Cloud ALM does not return images`;

async function readDocument(
  clients: CalmClients,
  id: string,
  notRead: string[],
): Promise<LinkedDocument | undefined> {
  let record: CloudAlmRecord;
  try {
    record = (await clients.getOData('documents', 'Documents', id)) as CloudAlmRecord;
  } catch (error) {
    if (!gone(error)) throw error;
    notRead.push(`a linked document that Cloud ALM does not show to ECF (${id})`);
    return undefined;
  }
  const displayId = text(record.displayId) || id;
  const plain = textOfHtml(text(record.content));
  const { text: content, cut } = cutText(plain.text, MAX_DOCUMENT_CHARACTERS);
  if (cut > 0) notRead.push(`the last ${cut} characters of document ${displayId}`);
  if (plain.unread) notRead.push(tooLong(plain.unread, `document ${displayId}`));
  if (plain.images > 0) notRead.push(images(plain.images, `document ${displayId}`));
  return {
    id,
    displayId,
    title: text(record.title) || displayId,
    type: text(record.documentTypeCode) || null,
    text: content,
    images: plain.images,
  };
}

/**
 * One document by its id, as project knowledge (requirement AI-07). Longer than a linked
 * document may be: a guideline is read as a whole where it can.
 */
export async function readKnowledgeDocument(
  clients: CalmClients,
  id: string,
): Promise<KnowledgeDocument | undefined> {
  if (!isGuid(id)) return undefined;
  let record: CloudAlmRecord;
  try {
    record = (await clients.getOData('documents', 'Documents', id)) as CloudAlmRecord;
  } catch (error) {
    if (!gone(error)) throw error;
    return undefined;
  }
  const displayId = text(record.displayId) || id;
  const plain = textOfHtml(text(record.content));
  const { text: content, cut } = cutText(plain.text, MAX_KNOWLEDGE_CHARACTERS);
  return {
    id,
    displayId,
    title: text(record.title) || displayId,
    type: text(record.documentTypeCode) || null,
    text: content,
    images: plain.images,
    changedAt: text(record.modifiedAt) || text(record.lastChangedAt) || null,
    // What was not read of the text, and what of the HTML behind it: both are missing.
    cut: cut + (plain.unread ?? 0),
  };
}

/**
 * @param convert Turns the record of Cloud ALM into ECF's work item, as the reading at intervals
 *   does.
 */
export async function readTaskDetail(
  clients: CalmClients,
  ref: WorkItemRef,
  convert: (record: unknown) => WorkItem,
): Promise<WorkItemDetail | undefined> {
  if (!isGuid(ref.id)) return undefined;
  const path = `/tasks/${ref.id}`;
  let record: CloudAlmRecord;
  try {
    record = (await clients.getRest('tasks', path)) as CloudAlmRecord;
  } catch (error) {
    if (gone(error)) return undefined;
    throw error;
  }
  const item = convert(record);
  const notRead: string[] = [];

  const plain = textOfHtml(text(record.description));
  const { text: description, cut } = cutText(plain.text, MAX_DESCRIPTION_CHARACTERS);
  if (cut > 0) notRead.push(`the last ${cut} characters of the description`);
  if (plain.unread) notRead.push(tooLong(plain.unread, 'the description'));
  if (plain.images > 0) notRead.push(images(plain.images, 'the description'));

  // What hangs on the task is asked for at the same time, not one after the other: the
  // request budget of the connection paces the calls, whoever makes them.
  const [assigned, relations, references] = await Promise.all([
    clients.getRest('tasks', `${path}/documentAssignments`),
    clients.getRest('tasks', `${path}/relations`),
    clients.getRest('tasks', `${path}/references`),
  ]);
  const assignments = listOf(assigned, 'the documents of a task');
  const documentIds = [...new Set(assignments.map((row) => text(row.documentId)).filter(isGuid))];
  if (documentIds.length > MAX_DOCUMENTS) {
    notRead.push(`${documentIds.length - MAX_DOCUMENTS} of ${documentIds.length} linked documents`);
  }
  const documents: LinkedDocument[] = [];
  const read = await Promise.all(
    documentIds.slice(0, MAX_DOCUMENTS).map(async (id) => {
      const notes: string[] = [];
      return { document: await readDocument(clients, id, notes), notes };
    }),
  );
  // In the order of the task, whichever document answered first.
  for (const { document, notes } of read) {
    if (document) documents.push(document);
    notRead.push(...notes);
  }

  const related: RelatedWorkItem[] = [];
  for (const row of listOf(relations, 'the relations of a task')) {
    const relation = RELATIONS[text(row.type)];
    const id = text(row.relationTaskId);
    if (relation && isGuid(id)) related.push({ relation, ref: { kind: 'task', id } });
  }

  // A reference is written by whoever may write the task, and ECF shows it as a link and
  // hands it to agents: only an address of the web is one, never `javascript:` or `file:`.
  const links: WebLink[] = listOf(references, 'the references of a task')
    .map((row) => ({ name: text(row.name), url: text(row.url).trim() }))
    .filter((link) => isWebAddress(link.url));

  return {
    item,
    title: text(record.title),
    description,
    images: plain.images,
    documents,
    related,
    links,
    notRead,
  };
}

/** A feature with its description. What is linked to a feature is not read yet. */
export async function readFeatureDetail(
  clients: CalmClients,
  ref: WorkItemRef,
  convert: (record: unknown) => WorkItem,
): Promise<WorkItemDetail | undefined> {
  if (!isGuid(ref.id)) return undefined;
  let record: CloudAlmRecord;
  try {
    record = (await clients.getOData('features', 'Features', ref.id)) as CloudAlmRecord;
  } catch (error) {
    if (gone(error)) return undefined;
    throw error;
  }
  const plain = textOfHtml(text(record.description));
  const { text: description, cut } = cutText(plain.text, MAX_DESCRIPTION_CHARACTERS);
  const notRead = ['what is linked to the feature'];
  if (cut > 0) notRead.push(`the last ${cut} characters of the description`);
  if (plain.unread) notRead.push(tooLong(plain.unread, 'the description'));
  if (plain.images > 0) notRead.push(images(plain.images, 'the description'));
  return {
    item: convert(record),
    title: text(record.title),
    description,
    images: plain.images,
    documents: [],
    related: [],
    links: [],
    notRead,
  };
}
