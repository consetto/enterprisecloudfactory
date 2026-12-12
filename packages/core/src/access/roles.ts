/**
 * The roles of Enterprise Cloud Factory (requirements NFR-01, D61).
 *
 * A role says what a person may do in general. Whether they may do it in a given project is a
 * second question, answered by project access. Who is asked first for one work item is a third:
 * the person Cloud ALM names on it. Everyone with the role may act.
 *
 * The names follow the people of a project and, where Cloud ALM has a word, Cloud ALM: a
 * requirement engineer works on requirements, a developer on features, a reviewer on pull
 * requests. A person can hold several roles.
 */
export const ROLES = {
  Viewer: 'Sees runs, artifacts and findings of the projects they have access to.',
  RequirementEngineer:
    'Works on requirements: has them reviewed, answers what the review asks, and approves that a requirement is ready for development.',
  Developer:
    'Works on features: starts the stages in which an agent writes a design or code, takes and changes what was written, and repairs a run.',
  Reviewer: 'Approves pull requests.',
  ProcessAdmin: 'Maintains process templates and activates their revisions.',
  SystemAdmin: 'Configures the installation: connections, project access, limits, the kill switch.',
  Auditor: 'Reads the audit record and has it verified.',
} as const;

export type Role = keyof typeof ROLES;

export const ROLE_NAMES = Object.keys(ROLES) as Role[];

export function isRole(name: string): name is Role {
  return Object.hasOwn(ROLES, name);
}
