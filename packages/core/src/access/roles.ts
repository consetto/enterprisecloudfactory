/**
 * The roles of Enterprise Cloud Factory (requirements NFR-01).
 *
 * A role says what a person may do in general. Whether they may do it in a given project is a
 * second question, answered by project access.
 */
export const ROLES = {
  Viewer: 'Sees runs, artifacts and findings of the projects they have access to.',
  Contributor: 'Starts and stops runs, answers questions of agents, triggers rework.',
  Approver: 'Decides at approval gates.',
  ProcessOwner: 'Maintains process templates and activates their revisions.',
  Administrator:
    'Configures the installation: connections, project access, limits, the kill switch.',
  Auditor: 'Reads the audit record and has it verified.',
} as const;

export type Role = keyof typeof ROLES;

export const ROLE_NAMES = Object.keys(ROLES) as Role[];

export function isRole(name: string): name is Role {
  return Object.hasOwn(ROLES, name);
}
