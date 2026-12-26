/**
 * Connecting Cloud ALM projects to this installation. Only work items of a connected project are
 * read and stored.
 */
import { WORK_ITEM_KINDS, type WorkItemPort } from '@ecf/core';
import cds from '@sap/cds';
import { recordAuditEvent } from '../audit/audit-store.ts';

const PROJECTS = 'ecf.Projects';
const CURSORS = 'ecf.ReadCursors';

/**
 * A project that is connected again after it was not read for longer than this starts from
 * what Cloud ALM holds then. Within it, the reading continues where it stopped.
 */
export const NEW_BASELINE_AFTER_MS = 24 * 60 * 60_000;

/** What the person who connects a project again is told when its reading starts anew. */
export const NEW_BASELINE_NOTE =
  'The project was not read for more than 24 hours. ECF takes what Cloud ALM holds now as the start: what changed in the meantime starts no run.';

export interface ProjectRow {
  ID: string;
  name: string;
  active: boolean;
  connectedAt: string;
  connectedBy: string;
  /** Set by `connectProject` when the reading starts anew: see `NEW_BASELINE_NOTE`. */
  newBaseline?: boolean;
}

/** A request that cannot be carried out as asked; `status` is the HTTP status it deserves. */
export class ProjectError extends Error {
  override readonly name = 'ProjectError';
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

async function inTransaction<T>(work: () => Promise<T>): Promise<T> {
  const context = cds.context as { tx?: unknown } | undefined;
  return context?.tx ? work() : cds.tx(work);
}

/**
 * Connects a project: checks that the work item system has it, stores it with a position for each
 * kind of work item, and records who did it.
 *
 * Connecting a disconnected project again continues where its reading stopped, when that was
 * not long ago. After more than a day it starts from a new baseline: otherwise every work item
 * that changed in the weeks between would count as changed now, and each requirement that
 * became ready in that time would start a run, with what a run costs, at the same moment.
 */
export async function connectProject(
  port: WorkItemPort,
  projectId: string,
  person: string,
): Promise<ProjectRow> {
  // Asked before any transaction is open: the answer can take seconds.
  const project = await port.findProject(projectId);
  if (!project) {
    throw new ProjectError(
      404,
      'Cloud ALM has no such project, or does not show it to the API service instance of ECF.',
    );
  }
  return inTransaction(async () => {
    const { SELECT, INSERT, UPDATE } = cds.ql;
    const existing = (await SELECT.one.from(PROJECTS).where({ ID: project.id }).forUpdate()) as
      | ProjectRow
      | undefined;
    if (existing?.active) throw new ProjectError(409, 'This project is already connected.');
    const now = new Date().toISOString();
    let newBaseline = false;
    if (existing) {
      await UPDATE.entity(PROJECTS)
        .set({ active: true, name: project.name, connectedAt: now, connectedBy: person })
        .where({ ID: project.id });
      const cursors = (await SELECT.from(CURSORS)
        .where({ project_ID: project.id })
        .forUpdate()) as {
        kind: string;
        revision: number;
        baselineAt: string | null;
        lastSuccessAt: string | null;
      }[];
      const lastRead = Math.max(
        ...cursors.map((cursor) =>
          cursor.lastSuccessAt === null ? 0 : new Date(cursor.lastSuccessAt).getTime(),
        ),
      );
      newBaseline =
        cursors.some((cursor) => cursor.baselineAt !== null) &&
        Date.now() - lastRead > NEW_BASELINE_AFTER_MS;
      if (newBaseline) {
        for (const cursor of cursors) {
          await UPDATE.entity(CURSORS)
            .set({
              changedUpTo: null,
              baselineAt: null,
              // A read that is still on its way gives way to this.
              revision: cursor.revision + 1,
              consecutiveFailures: 0,
              lastError: null,
            })
            .where({ project_ID: project.id, kind: cursor.kind });
        }
      }
    } else {
      await INSERT.into(PROJECTS).entries({
        ID: project.id,
        name: project.name,
        active: true,
        connectedAt: now,
        connectedBy: person,
      });
      for (const kind of WORK_ITEM_KINDS) {
        await INSERT.into(CURSORS).entries({ project_ID: project.id, kind });
      }
    }
    await recordAuditEvent({
      actor: { kind: 'person', id: person },
      action: 'project.connected',
      subject: { type: 'project', id: project.id },
      details: {
        name: project.name,
        again: existing !== undefined,
        ...(newBaseline ? { newBaseline } : {}),
      },
    });
    const row = (await SELECT.one.from(PROJECTS).where({ ID: project.id })) as ProjectRow;
    return newBaseline ? { ...row, newBaseline } : row;
  });
}

/** Stops the reading of a project. What was read stays. */
export async function disconnectProject(projectId: string, person: string): Promise<ProjectRow> {
  return inTransaction(async () => {
    const { SELECT, UPDATE } = cds.ql;
    const existing = (await SELECT.one.from(PROJECTS).where({ ID: projectId }).forUpdate()) as
      | ProjectRow
      | undefined;
    if (!existing) throw new ProjectError(404, 'This project is not connected.');
    if (!existing.active) throw new ProjectError(409, 'This project is already disconnected.');
    await UPDATE.entity(PROJECTS).set({ active: false }).where({ ID: projectId });
    await recordAuditEvent({
      actor: { kind: 'person', id: person },
      action: 'project.disconnected',
      subject: { type: 'project', id: projectId },
      details: { name: existing.name },
    });
    return (await SELECT.one.from(PROJECTS).where({ ID: projectId })) as ProjectRow;
  });
}
