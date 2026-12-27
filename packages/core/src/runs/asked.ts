/**
 * Whose turn it is in a run: which role steers it where it is, and which role is asked for what
 * it waits for (requirements D61, RUN-04).
 *
 * A run for a requirement begins with work on the requirement itself, in Cloud ALM: a review, an
 * approval there. That part belongs to the requirement engineers. From the first stage that
 * works in git or in an SAP system, or for which a person answers for what an agent writes, the
 * run belongs to the developers, and stays theirs to its end.
 */
import type { Role } from '../access/roles.ts';
import { type Stage, stageOf, type Template } from '../templates/model.ts';
import type { RunState } from './engine.ts';

/** The result of the one kind of agent step that works on the requirement itself. */
const REQUIREMENT_REVIEW = 'requirement-review';

/**
 * Whether a stage does nothing but review the requirement and write to Cloud ALM. A review of
 * code is an agent that reviews as well, but what it reviews is a pull request.
 */
function staysWithTheRequirement(stage: Stage): boolean {
  if (stage.accountable !== undefined) return false;
  if (stage.gate?.approval?.channel === 'pull-request') return false;
  return (stage.steps ?? []).every(
    (step) =>
      step.type === 'cloud-alm' ||
      step.type === 'notification' ||
      (step.type === 'agent' && step.result === REQUIREMENT_REVIEW),
  );
}

/**
 * The role that steers a run in a stage: pauses, resumes, cancels it and repairs a failed step.
 * Requirement engineers up to the first stage that leaves the requirement, developers from
 * there on, also in a later stage that by itself would only write to Cloud ALM.
 */
export function steeredBy(template: Template, stage: string): Role {
  for (const candidate of template.stages) {
    if (!staysWithTheRequirement(candidate)) return 'Developer';
    if (candidate.id === stage) return 'RequirementEngineer';
  }
  return 'Developer';
}

/**
 * The role of the people who can continue a run without the AI review of a stage, when every
 * model declined it: who approves at the next gate. That is the role of the next approval in a
 * pull request, from this stage on; where the next approval is given in Cloud ALM, which names
 * no role, or where none follows, the role that steers the run in the stage.
 *
 * A template can name a role that does not exist; the name is returned as it is, and nobody
 * holds it.
 */
export function continuedBy(template: Template, stage: string): string {
  const from = template.stages.findIndex((candidate) => candidate.id === stage);
  for (const candidate of from < 0 ? [] : template.stages.slice(from)) {
    const approval = candidate.gate?.approval;
    if (approval === undefined) continue;
    if (approval.channel === 'pull-request') return approval.by;
    break;
  }
  return steeredBy(template, stage);
}

/**
 * The role of the people who can do what a run waits for, or nothing when it waits for nobody.
 *
 * - To be started: the role the template names for the stage.
 * - An approval in a pull request: the role the template names for it.
 * - An approval in Cloud ALM, a failed step, a pause, a commit that is missing: the role that
 *   steers the run where it is.
 *
 * A template can name a role that does not exist; the name is returned as it is, and nobody
 * holds it.
 */
export function askedOf(template: Template, state: RunState): string | undefined {
  if (state.end) return undefined;
  const stage = stageOf(template, state.stage);
  const steers = steeredBy(template, stage.id);
  if (state.paused || state.failure) return steers;
  switch (state.waiting) {
    case 'starter':
      return stage.accountable?.role ?? steers;
    case 'decision': {
      const approval = stage.gate?.approval;
      return approval?.channel === 'pull-request' ? approval.by : steers;
    }
    case 'revision':
      return steers;
    default:
      return undefined;
  }
}
