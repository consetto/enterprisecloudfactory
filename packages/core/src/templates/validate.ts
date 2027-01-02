/**
 * The checks a template must pass before it is activated (requirement TPL-14), beyond the shape
 * the published schema already fixes.
 *
 * Every rule here can be decided from the template and from what the installation says it can
 * run. Checks that need Cloud ALM, such as whether a status exists, belong to the adapter.
 */
import {
  type Approval,
  type CheckStep,
  CONTENT_FIELDS,
  DEFAULT_MAX_ROUNDS,
  durationMs,
  GIT_CHECK,
  isAgentReview,
  MAX_STEP_TIME_MS,
  RESULT_DEFINITIONS,
  type ResultDefinition,
  type Stage,
  type Step,
  type Template,
  TRIGGER_FIELDS,
} from './model.ts';

/** Where in the template something is wrong, and what. */
export interface Problem {
  /** Keys and indexes from the root of the template to the place. */
  readonly path: readonly (string | number)[];
  readonly message: string;
}

/** What the installation says about the steps and files a template uses. */
export interface TemplateSupport {
  /** Why this installation cannot run the step as written; empty when it can. */
  stepProblems(step: Step, stage: Stage): readonly string[];
  /** Result definitions that executors bring, beside those of the core. */
  readonly results?: Readonly<Record<string, ResultDefinition>>;
  /** Whether a file the template refers to exists next to it. */
  fileExists?(path: string): boolean;
}

export interface TemplateValidation {
  readonly problems: readonly Problem[];
  /** What people who activate the template or look at its runs must be told (D34). */
  readonly notices: readonly string[];
}

/** A relative path inside the template's folder: no way up, no absolute path, no backslash. */
function isInsidePath(path: string): boolean {
  if (path === '' || path.startsWith('/') || path.includes('\\') || path.includes('\0')) {
    return false;
  }
  return path.split('/').every((part) => part !== '' && part !== '.' && part !== '..');
}

const PLACEHOLDER = /\{([^{}]*)\}/g;
const PLACEHOLDERS = ['workItem.displayId', 'workItem.id', 'run.id'];

function duplicates(ids: readonly string[]): string[] {
  const seen = new Set<string>();
  const twice = new Set<string>();
  for (const id of ids) {
    if (seen.has(id)) twice.add(id);
    seen.add(id);
  }
  return [...twice];
}

export function validateTemplate(
  template: Template,
  support?: TemplateSupport,
): TemplateValidation {
  const problems: Problem[] = [];
  const notices: string[] = [];
  const problem = (path: readonly (string | number)[], message: string) =>
    problems.push({ path, message });
  const results = { ...RESULT_DEFINITIONS, ...support?.results };

  // What starts a run.
  const object = template.start.workItem;
  const fields = TRIGGER_FIELDS[object];
  if (!fields.includes(template.start.when.field)) {
    problem(
      ['start', 'when', 'field'],
      `A ${object} has no field "${template.start.when.field}" that can start a run. Possible: ${summary(fields)}.`,
    );
  }

  // What a change of the work item outdates.
  (template.changes ?? []).forEach((change, index) => {
    for (const name of change.fields) {
      if (!CONTENT_FIELDS.includes(name)) {
        problem(
          ['changes', index, 'fields'],
          `A change of "${name}" outdates no stage. Possible: ${summary(CONTENT_FIELDS)}.`,
        );
      }
    }
    if (!template.stages.some((stage) => stage.id === change.outdates)) {
      problem(['changes', index, 'outdates'], `The template has no stage "${change.outdates}".`);
    }
  });

  // The cost of a whole run: a step whose own limit is above it could never start.
  const runCost = template.limits?.cost;
  if (runCost !== undefined) {
    template.stages.forEach((stage, index) => {
      (stage.steps ?? []).forEach((step, stepIndex) => {
        const cost = step.type === 'agent' ? step.limits?.cost : undefined;
        if (cost !== undefined && cost > runCost) {
          problem(
            ['stages', index, 'steps', stepIndex, 'limits', 'cost'],
            `Step "${step.id}" may cost ${cost.toFixed(2)} US dollars, and a whole run ${runCost.toFixed(2)}: the step could never start.`,
          );
        }
      });
    });
  }

  // Names.
  for (const id of duplicates(template.stages.map((stage) => stage.id))) {
    problem(['stages'], `Two stages are called "${id}".`);
  }
  const stepIds = template.stages.flatMap((stage) => (stage.steps ?? []).map((step) => step.id));
  for (const id of duplicates(stepIds)) {
    problem(['stages'], `Two steps are called "${id}". Step names are unique in a template.`);
  }

  const returnedTo = new Set<string>();
  /** Whether a pull request approval lies between the last generated revision and this point. */
  let approvedByPerson = false;
  let ended: string | undefined;

  template.stages.forEach((stage, index) => {
    const at = ['stages', index] as const;
    const steps = stage.steps ?? [];

    if (ended !== undefined) {
      problem(at, `Stage "${stage.id}" is never reached: every run ends in stage "${ended}".`);
    }
    if (steps.length === 0 && !stage.gate?.approval) {
      problem(at, `Stage "${stage.id}" has neither a step nor an approval.`);
    }

    const generates = steps.some((step) => step.type === 'agent' && step.mode === 'generate');
    if (generates && !stage.accountable) {
      problem(
        at,
        `Stage "${stage.id}" has an agent that generates, so it must say who answers for the result: accountable, with the role that may start it.`,
      );
    }

    steps.forEach((step, stepIndex) => {
      const stepAt = [...at, 'steps', stepIndex];
      checkLimits(step, stepAt, problem);

      if (step.type === 'agent') {
        // A new revision exists from here on, and no person has approved it yet.
        if (step.mode === 'generate') approvedByPerson = false;
        const files: [(string | number)[], string | undefined][] = [
          [['role'], step.role],
          [['criteria'], step.criteria],
          ...(step.knowledge ?? []).map((path, index): [(string | number)[], string] => [
            ['knowledge', index],
            path,
          ]),
        ];
        for (const [where, path] of files) {
          if (path === undefined) continue;
          if (!isInsidePath(path)) {
            problem([...stepAt, ...where], `"${path}" is not a path inside the template's folder.`);
          } else if (support?.fileExists && !support.fileExists(path)) {
            problem([...stepAt, ...where], `The file "${path}" is missing next to the template.`);
          }
        }
        if (!Object.hasOwn(results, step.result)) {
          problem(
            [...stepAt, 'result'],
            `No result definition is called "${step.result}". Known: ${summary(Object.keys(results))}.`,
          );
        }
        if (step.artifact) {
          checkArtifactPath(step.artifact.path, [...stepAt, 'artifact', 'path'], problem);
        }
        if (step.design !== undefined) {
          // The review of a feature reads one design for each of its requirements.
          checkArtifactPath(
            step.design,
            [...stepAt, 'design'],
            problem,
            step.result === 'transport-review' ? ['requirement.displayId'] : PLACEHOLDERS,
          );
        }
        if (
          step.limits?.turns !== undefined &&
          step.sapSystem === undefined &&
          step.result !== 'code-review' &&
          step.result !== 'design' &&
          step.runs !== 'runner'
        ) {
          problem(
            [...stepAt, 'limits', 'turns'],
            `Step "${step.id}" has no tools, so it takes one request and needs no limit for turns.`,
          );
        }
        if (step.declined !== undefined && !isAgentReview(step)) {
          problem(
            [...stepAt, 'declined'],
            `Step "${step.id}" is no review of a requirement, of code or of a feature: only for such a review can a template say what happens when every model declines it.`,
          );
        }
        if (step.commands !== undefined && step.runs !== 'runner') {
          problem(
            [...stepAt, 'commands'],
            `Step "${step.id}" runs in the backend, where an agent runs no commands.`,
          );
        }
        if (step.limits?.time === undefined || step.limits.cost === undefined) {
          problem(
            [...stepAt, 'limits'],
            `Agent step "${step.id}" needs a limit for time and for cost.`,
          );
        }
      }

      if (step.type === 'check' && step.target === 'development') {
        checkDevelopmentTarget(step, stage, stepAt, approvedByPerson, problem, notices);
      }
      if (step.type === 'check' && step.target === 'transports') {
        if (template.start.workItem !== 'feature') {
          problem(
            [...stepAt, 'target'],
            `Step "${step.id}" checks the transport requests of a feature, and the template starts with a ${template.start.workItem}.`,
          );
        }
        const comparesGit = step.checks.includes(GIT_CHECK);
        if (comparesGit && step.checks.length > 1) {
          problem(
            [...stepAt, 'checks'],
            `Step "${step.id}" compares with git and runs other checks: the check "${GIT_CHECK}" stands alone in a step, after the checks of the system.`,
          );
        }
        if (comparesGit && step.notInGit === undefined) {
          problem(
            [...stepAt, 'notInGit'],
            `Step "${step.id}" compares with git and does not say what happens to code that is not in git: notInGit is "fail" or "pull-request".`,
          );
        }
        if (
          comparesGit &&
          !steps
            .slice(0, stepIndex)
            .some(
              (earlier) =>
                earlier.type === 'check' &&
                earlier.target === 'transports' &&
                !earlier.checks.includes(GIT_CHECK),
            )
        ) {
          problem(
            stepAt,
            `Step "${step.id}" compares what the transport requests hold with git: a check of the transport requests comes before it in the stage, which reads them.`,
          );
        }
        // Nothing is brought into a system, so what steers a deployment has no place here.
        for (const name of ['unapproved', 'workItemStatus', 'transport'] as const) {
          if (step[name] !== undefined) {
            problem(
              [...stepAt, name],
              `Step "${step.id}" brings nothing into a system: "${name}" is for a check that deploys.`,
            );
          }
        }
      }
      if (
        step.type === 'check' &&
        step.notInGit !== undefined &&
        !(step.target === 'transports' && step.checks.includes(GIT_CHECK))
      ) {
        problem(
          [...stepAt, 'notInGit'],
          `Step "${step.id}" does not compare with git; notInGit is for the check "${GIT_CHECK}" of what transport requests hold.`,
        );
      }
      if (
        step.type === 'check' &&
        step.mark !== undefined &&
        !(step.target === 'transports' && !step.checks.includes(GIT_CHECK))
      ) {
        problem(
          [...stepAt, 'mark'],
          `Step "${step.id}" does not check the transport requests of a feature; mark is for the step that does, and says how the result of the run is shown on the feature.`,
        );
      }
      if (step.type === 'check' && step.restore !== undefined && step.target !== 'sandbox') {
        problem(
          [...stepAt, 'restore'],
          `Step "${step.id}" does not check in a sandbox; restore is for checks in a sandbox, which ECF restores after each check.`,
        );
      }
      if (step.type === 'check' && step.notRun !== undefined && step.target !== 'offline') {
        problem(
          [...stepAt, 'notRun'],
          `Step "${step.id}" checks in a system, where a check that did not run always stops the stage; notRun is for checks without a system.`,
        );
      }

      for (const message of support?.stepProblems(step, stage) ?? []) {
        problem(stepAt, message);
      }
    });

    if (stage.route) {
      const routeAt = [...at, 'route'];
      /** The values a result named as `step.output` can have, or what is wrong with the name. */
      const valuesOf = (by: string, where: readonly (string | number)[]) => {
        const [stepId, output, ...rest] = by.split('.');
        const step = steps.find((candidate) => candidate.id === stepId);
        const definition =
          step?.type === 'agent' && Object.hasOwn(results, step.result)
            ? results[step.result]?.outputs[output ?? '']
            : undefined;
        if (!step || output === undefined || rest.length > 0) {
          problem(
            where,
            `"${by}" must name a step of stage "${stage.id}" and one of its results, as in "review.approach".`,
          );
          return undefined;
        }
        if (definition?.type !== 'enum') {
          problem(
            where,
            `Step "${step.id}" has no result "${output}" with a fixed list of values to route by.`,
          );
          return undefined;
        }
        return definition.values;
      };
      /** Whether the listed values are values the result can have; and whether they are all of them. */
      const covers = (
        by: string,
        listed: readonly string[],
        possible: readonly string[],
        where: readonly (string | number)[],
      ) => {
        const unknown = listed.filter((value) => !possible.includes(value));
        if (unknown.length > 0) {
          problem(
            where,
            `"${by}" is never ${summary(unknown, 'or')}. Possible: ${summary(possible)}.`,
          );
        }
        if (duplicates(listed).length > 0) problem(where, 'A value is listed twice.');
        return possible.every((value) => listed.includes(value));
      };

      const { route } = stage;
      const possible = valuesOf(route.by, [...routeAt, 'by']);
      let always =
        possible !== undefined && covers(route.by, route.end, possible, [...routeAt, 'end']);
      if (route.and) {
        const also = valuesOf(route.and.by, [...routeAt, 'and', 'by']);
        always =
          also !== undefined &&
          covers(route.and.by, route.and.in, also, [...routeAt, 'and', 'in']) &&
          always;
      }
      if (always) ended = stage.id;
    }

    const gate = stage.gate;
    if (gate) {
      const gateAt = [...at, 'gate'];
      if (gate.timeLimit !== undefined) {
        if (durationMs(gate.timeLimit) === undefined) {
          problem(
            [...gateAt, 'timeLimit'],
            `"${gate.timeLimit}" is not a duration such as 10m, 4h or 14d.`,
          );
        }
        if (!gate.approval) {
          problem([...gateAt, 'timeLimit'], 'A time limit needs an approval to wait for.');
        }
      }
      if (gate.approval) {
        checkApproval(gate.approval, template, [...gateAt, 'approval'], problem);
        if (gate.approval.channel === 'pull-request') approvedByPerson = true;
      }
      const returns: [key: 'onReject' | 'onChangeRequest', to: string][] = [];
      if (typeof gate.onReject === 'object') returns.push(['onReject', gate.onReject.returnTo]);
      if (gate.onChangeRequest) {
        returns.push(['onChangeRequest', gate.onChangeRequest.returnTo]);
        if (gate.approval?.channel !== 'pull-request') {
          problem(
            [...gateAt, 'onChangeRequest'],
            'Changes are asked for in a pull request: onChangeRequest needs an approval with the channel pull-request.',
          );
        }
      }
      for (const [key, to] of returns) {
        const target = template.stages.findIndex((candidate) => candidate.id === to);
        if (target < 0) {
          problem([...gateAt, key, 'returnTo'], `No stage is called "${to}".`);
        } else if (target > index) {
          problem(
            [...gateAt, key, 'returnTo'],
            `A rejected stage returns to itself or to an earlier stage. "${to}" comes later.`,
          );
        } else {
          // A run that returns passes the stages in between again, in the same order. What holds
          // for a stage on the way down therefore holds in every round, and each of them is
          // entered more than once.
          for (const between of template.stages.slice(target, index + 1)) {
            returnedTo.add(between.id);
          }
        }
      }
    }
  });

  template.stages.forEach((stage, index) => {
    if (stage.maxRounds !== undefined && !returnedTo.has(stage.id)) {
      problem(
        ['stages', index, 'maxRounds'],
        `No stage returns to "${stage.id}", so it is entered once and needs no maxRounds.`,
      );
    }
  });

  return { problems, notices };
}

/** How often a stage that others return to may be entered. */
export function maxRoundsOf(stage: Stage): number {
  return stage.maxRounds ?? DEFAULT_MAX_ROUNDS;
}

function summary(values: readonly string[], joiner = 'and'): string {
  const quoted = values.map((value) => `"${value}"`);
  if (quoted.length > 8) return `${quoted.slice(0, 8).join(', ')} and ${quoted.length - 8} more`;
  if (quoted.length <= 1) return quoted.join('');
  return `${quoted.slice(0, -1).join(', ')} ${joiner} ${quoted.at(-1)}`;
}

type Report = (path: readonly (string | number)[], message: string) => void;

function checkLimits(step: Step, at: readonly (string | number)[], problem: Report): void {
  const time = step.limits?.time;
  if (time === undefined) return;
  const limit = durationMs(time);
  if (limit === undefined) {
    problem([...at, 'limits', 'time'], `"${time}" is not a duration such as 10m, 4h or 14d.`);
  } else if (limit > MAX_STEP_TIME_MS) {
    problem(
      [...at, 'limits', 'time'],
      `Step "${step.id}" may take ${time}, and a step may take ${MAX_STEP_TIME_MS / 86_400_000} days at most. A wait for people is a gate with a time limit.`,
    );
  }
}

function checkArtifactPath(
  path: string,
  at: readonly (string | number)[],
  problem: Report,
  placeholders: readonly string[] = PLACEHOLDERS,
): void {
  const unknown = [...path.matchAll(PLACEHOLDER)]
    .map((match) => match[1] as string)
    .filter((name) => !placeholders.includes(name));
  if (unknown.length > 0) {
    problem(
      at,
      `Unknown placeholder ${summary(unknown)}. Possible: ${summary(placeholders.map((name) => `{${name}}`))}.`,
    );
  }
  if (!isInsidePath(path.replace(PLACEHOLDER, 'x'))) {
    problem(at, `"${path}" is not a path inside the repository.`);
  }
}

function checkApproval(
  approval: Approval,
  template: Template,
  at: readonly (string | number)[],
  problem: Report,
): void {
  if (approval.channel !== 'cloud-alm') return;
  const object = template.start.workItem;
  if (approval.field !== 'approvalState' && approval.field !== 'status') {
    problem(
      [...at, 'field'],
      `An approval in Cloud ALM uses the field "approvalState" or "status", not "${approval.field}".`,
    );
  } else if (!TRIGGER_FIELDS[object].includes(approval.field)) {
    problem([...at, 'field'], `A ${object} has no field "${approval.field}".`);
  }
  if (approval.rejected !== undefined && approval.rejected === approval.approved) {
    problem([...at, 'rejected'], 'Approved and rejected are the same value.');
  }
}

/**
 * Code reaches the development system only after a person approved it, unless the template says
 * otherwise in so many words (D34, GOV-10). Only an approval in a pull request counts: it is the
 * one channel in which ECF knows who approved which revision (GOV-11).
 */
function checkDevelopmentTarget(
  step: CheckStep,
  stage: Stage,
  at: readonly (string | number)[],
  approvedByPerson: boolean,
  problem: Report,
  notices: string[],
): void {
  if (step.workItemStatus === undefined) {
    problem(
      [...at, 'workItemStatus'],
      `Step "${step.id}" deploys to the development system, so it names the statuses of the work item that allow it (workItemStatus).`,
    );
  }
  if (step.unapproved === 'allow') {
    if (!approvedByPerson) {
      notices.push(
        `Stage "${stage.id}" writes code into the development system that no person has approved (step "${step.id}").`,
      );
    }
    return;
  }
  if (!approvedByPerson) {
    problem(
      at,
      `Step "${step.id}" brings code into the development system before a person approved it in a pull request. Put an approval before it, use a sandbox, or allow it explicitly with "unapproved: allow".`,
    );
  }
}
