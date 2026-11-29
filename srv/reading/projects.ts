/**
 * Connecting Cloud ALM projects to this installation. Only work items of a connected project are
 * read and stored.
 */
import { WORK_ITEM_KINDS, type WorkItemPort } from '@ecf/core';
import cds from '@sap/cds';
import { recordAuditEvent } from '../audit/audit-store.ts';

const PROJECTS = 'ecf.Projects';
const CURSORS = 'ecf.ReadCursors';

export interface ProjectRow {
  ID: string;
  name: string;
  active: boolean;
  connectedAt: string;
  connectedBy: string;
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
 * kind of work item, and records who did it. Connecting a disconnected project again continues
 * where its reading stopped.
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
    if (existing) {
      await UPDATE.entity(PROJECTS)
        .set({ active: true, name: project.name, connectedAt: now, connectedBy: person })
        .where({ ID: project.id });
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
      details: { name: project.name, again: existing !== undefined },
    });
    return (await SELECT.one.from(PROJECTS).where({ ID: project.id })) as ProjectRow;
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
