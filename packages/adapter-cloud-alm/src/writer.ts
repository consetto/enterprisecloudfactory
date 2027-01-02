/**
 * What ECF writes to tasks of Cloud ALM: comments, links and tags (requirement CALM-07).
 *
 * Every write looks for its effect first, so that asking twice writes once (CALM-11). The client
 * below never repeats a write by itself. ECF changes only comments it wrote, adds links and tags,
 * and leaves everything else as people made it (VIS-15).
 *
 * Checked on a tenant on 2026-11-30: a comment keeps paragraphs, bold, italics, lists, tables,
 * links, code and headings; it is changed in place through `/tasks/comments/{id}`; Cloud ALM
 * accepts the same link twice, so ECF looks first; the call for tags takes the whole list, so ECF
 * reads the list just before; and none of the three moves the change time of the task.
 */
import {
  ApiError,
  type CalmClients,
  isGuid,
  odataString,
  UnexpectedResponseError,
} from '@consetto/calm-client';
import type { LinkedFeature, NewFeature, WebLink, WorkItemRef, WorkItemWriter } from '@ecf/core';

type CloudAlmRecord = Record<string, unknown>;

/** The name under which ECF marks the features it creates. */
const MARKER_NAME = 'Enterprise Cloud Factory';
/**
 * The statuses of a feature, as the Features interface writes them, in the order a feature
 * passes them. `IN_REALIZATION` is what the user interface calls "In Implementation". Checked on
 * a tenant on 2026-12-08: a feature goes from CREATED to IN_REALIZATION and not back, and not
 * from CREATED to IN_TESTING.
 */
const BEFORE_IMPLEMENTATION = ['CREATED', 'NOT_PLANNED'];
const IN_IMPLEMENTATION = 'IN_REALIZATION';

/** A feature of Cloud ALM as far as ECF works with it. */
export function linkedFeature(record: unknown): LinkedFeature {
  const row = record as CloudAlmRecord | undefined;
  if (typeof row?.uuid !== 'string' || typeof row.displayId !== 'string') {
    throw new UnexpectedResponseError('Cloud ALM did not return a feature');
  }
  return {
    id: row.uuid,
    displayId: row.displayId,
    title: typeof row.title === 'string' ? row.title : '',
    status: typeof row.statusCode === 'string' ? row.statusCode : '',
  };
}

function taskId(ref: WorkItemRef): string {
  if (ref.kind !== 'task') {
    // Decision D26: no substitute is built while Cloud ALM offers no comments on features.
    throw new UnexpectedResponseError(
      'Cloud ALM offers comments, links of this kind and tags for tasks only, not for features',
    );
  }
  if (!isGuid(ref.id)) throw new TypeError(`not a task id of Cloud ALM: "${ref.id}"`);
  return ref.id;
}

const listOf = (rows: unknown, what: string): CloudAlmRecord[] => {
  if (!Array.isArray(rows)) throw new UnexpectedResponseError(`Cloud ALM did not return ${what}`);
  return rows.filter((row): row is CloudAlmRecord => typeof row === 'object' && row !== null);
};

export class CloudAlmWriter implements WorkItemWriter {
  private readonly clients: CalmClients;
  readonly implementationStatus = IN_IMPLEMENTATION;

  constructor(clients: CalmClients) {
    this.clients = clients;
  }

  async putComment(ref: WorkItemRef, html: string, commentId?: string): Promise<string> {
    const id = taskId(ref);
    if (commentId !== undefined) {
      if (!isGuid(commentId)) throw new TypeError(`not a comment id of Cloud ALM: "${commentId}"`);
      await this.clients.updateOData('tasks', 'tasks/comments', commentId, { text: html });
      return commentId;
    }
    const created = (await this.clients.create('tasks', `tasks/${id}/comments`, {
      text: html,
    })) as CloudAlmRecord | undefined;
    if (typeof created?.id !== 'string') {
      throw new UnexpectedResponseError('Cloud ALM did not return the id of the new comment');
    }
    return created.id;
  }

  async findComment(ref: WorkItemRef, containing: string): Promise<string | undefined> {
    const comments = listOf(
      await this.clients.getRest('tasks', `/tasks/${taskId(ref)}/comments`),
      'the comments of a task',
    );
    const found = comments.find(
      (comment) => typeof comment.text === 'string' && comment.text.includes(containing),
    );
    return typeof found?.id === 'string' ? found.id : undefined;
  }

  async createFeature(feature: NewFeature): Promise<LinkedFeature> {
    if (!isGuid(feature.projectId)) throw new TypeError('not a project id of Cloud ALM');
    const created = await this.clients.create('features', 'Features', {
      title: feature.title.slice(0, 600),
      projectId: feature.projectId,
      description: feature.description,
      ...(feature.priority === null ? {} : { priorityCode: feature.priority }),
      ...(feature.release === null ? {} : { releaseId: feature.release }),
      ...(feature.scope === null ? {} : { scopeId: feature.scope }),
      toExternalReferences: [{ id: feature.marker, name: MARKER_NAME }],
      toURLReferences: feature.links.map((link) => ({
        name: link.name.slice(0, 255),
        url: link.url,
      })),
    });
    return linkedFeature(created);
  }

  async assignFeature(task: WorkItemRef, featureId: string): Promise<void> {
    const id = taskId(task);
    if (!isGuid(featureId)) throw new TypeError(`not a feature id of Cloud ALM: "${featureId}"`);
    // Cloud ALM refuses the same link twice, so ECF looks first and does not rely on the refusal.
    const linked = listOf(
      await this.clients.getRest('tasks', `/tasks/${id}/featureAssignments`),
      'the features of a task',
    );
    if (linked.some((row) => row.featureId === featureId)) return;
    await this.clients.create('tasks', `tasks/${id}/featureAssignments`, { featureId });
  }

  async startImplementation(featureId: string): Promise<'set' | 'already' | { refused: string }> {
    if (!isGuid(featureId)) throw new TypeError(`not a feature id of Cloud ALM: "${featureId}"`);
    const now = linkedFeature(await this.clients.getOData('features', 'Features', featureId));
    if (!BEFORE_IMPLEMENTATION.includes(now.status)) return 'already';
    try {
      await this.clients.updateOData('features', 'Features', featureId, {
        statusCode: IN_IMPLEMENTATION,
      });
      return 'set';
    } catch (error) {
      // A status Cloud ALM does not let a feature leave this way is an answer, not a fault.
      if (error instanceof ApiError && error.status === 400) return { refused: error.message };
      throw error;
    }
  }

  private async ensureFeatureLink(featureId: string, link: WebLink): Promise<void> {
    if (!isGuid(featureId)) throw new TypeError(`not a feature id of Cloud ALM: "${featureId}"`);
    const page = (await this.clients.listOData('features', 'URLReferences', {
      // The id of the feature is a text in this entity of the Features interface.
      filter: `parent_uuid eq ${odataString(featureId)}`,
      select: 'url',
    })) as (Record<string, unknown> & { value?: unknown }) | undefined;
    const existing = listOf(page?.value, 'the links of a feature');
    // A part of the list does not say that the link is missing: it would be added once more.
    if (typeof page?.['@odata.nextLink'] === 'string' || typeof page?.['@nextLink'] === 'string') {
      throw new UnexpectedResponseError('Cloud ALM returned only a part of the links of a feature');
    }
    if (existing.some((row) => row.url === link.url)) return;
    await this.clients.create('features', `Features/${featureId}/toURLReferences`, {
      name: link.name.slice(0, 255),
      url: link.url,
    });
  }

  async ensureReference(featureId: string, reference: string): Promise<void> {
    if (!isGuid(featureId)) throw new TypeError(`not a feature id of Cloud ALM: "${featureId}"`);
    const page = (await this.clients.listOData('features', 'ExternalReferences', {
      // Here the id of the feature is an id, not a text as in `URLReferences`.
      filter: `parent_uuid eq ${featureId} and id eq ${odataString(reference)}`,
    })) as (Record<string, unknown> & { value?: unknown }) | undefined;
    if (listOf(page?.value, 'the external references of a feature').length > 0) return;
    await this.clients.create('features', `Features/${featureId}/toExternalReferences`, {
      id: reference,
      name: MARKER_NAME,
    });
  }

  async ensureLink(ref: WorkItemRef, link: WebLink): Promise<void> {
    if (ref.kind === 'feature') return this.ensureFeatureLink(ref.id, link);
    const id = taskId(ref);
    const existing = listOf(
      await this.clients.getRest('tasks', `/tasks/${id}/references`),
      'the references of a task',
    );
    if (existing.some((row) => row.url === link.url)) return;
    await this.clients.create('tasks', `tasks/${id}/references`, {
      name: link.name,
      url: link.url,
    });
  }

  private async tagsOf(id: string): Promise<string[]> {
    const task = (await this.clients.getRest('tasks', `/tasks/${id}`)) as CloudAlmRecord;
    return Array.isArray(task.tags)
      ? task.tags.filter((tag): tag is string => typeof tag === 'string')
      : [];
  }

  async ensureTag(ref: WorkItemRef, tag: string): Promise<boolean> {
    const id = taskId(ref);
    const has = (tags: string[]) => tags.some((each) => each.toLowerCase() === tag.toLowerCase());
    // Read just before the write: the call takes the whole list, and a tag that is missing from
    // it is removed from the task.
    const before = await this.tagsOf(id);
    if (has(before)) return true;
    await this.clients.postChange('tasks', '/tasks/updateTags', {
      taskId: id,
      tags: [...before, tag],
    });
    // The call echoes what was sent, not what was stored. Only a read tells.
    return has(await this.tagsOf(id));
  }
}
