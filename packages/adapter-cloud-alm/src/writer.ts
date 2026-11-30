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
import { type CalmClients, isGuid, UnexpectedResponseError } from '@consetto/calm-client';
import type { WebLink, WorkItemRef, WorkItemWriter } from '@ecf/core';

type CloudAlmRecord = Record<string, unknown>;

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

  async ensureLink(ref: WorkItemRef, link: WebLink): Promise<void> {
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
