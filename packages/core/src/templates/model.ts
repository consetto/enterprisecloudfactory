/**
 * A process template as the core domain knows it (requirements 7.2; architecture, section 7.7).
 *
 * A template is a declarative description of one process: what starts a run, the stages a run
 * passes in order, the steps of each stage, and the gate at which a stage waits or decides. It
 * contains no expressions and no script: every condition is "this value is one of these".
 *
 * The shape of the file is fixed by the published schema in `@ecf/template-schema`. The types here
 * describe a template that has passed that schema.
 */
import type { Role } from '../access/roles.ts';
import { CODE_VERDICTS } from '../agents/code-review.ts';
import { APPROACHES, VERDICTS } from '../agents/requirement-review.ts';

/** The version of the template format this code reads. */
export const TEMPLATE_SCHEMA = 'ecf/template/v1';

/** How often a stage that others return to is entered, when the template does not say. */
export const DEFAULT_MAX_ROUNDS = 3;

/** How many turns with lookups an agent with tools gets when the template does not say. */
export const DEFAULT_LOOKUP_TURNS = 10;

/** The time a step may take when the template sets no limit, in milliseconds. */
export const DEFAULT_STEP_TIME_MS = 30 * 60_000;

/**
 * The longest time limit a template may give a step, in milliseconds: 14 days. A limit is kept
 * as a whole number of milliseconds and becomes a timer, and neither holds more than about 24
 * days. A wait for people is a gate, whose time limit has no such bound.
 */
export const MAX_STEP_TIME_MS = 14 * 86_400_000;

/** The kinds of work item that can drive a run, in ECF's names (requirement CALM-05). */
export const WORK_ITEM_OBJECTS = ['requirement', 'feature'] as const;
export type WorkItemObject = (typeof WORK_ITEM_OBJECTS)[number];

/**
 * The fields whose change can start a run or decide a gate, per kind of work item (TPL-05).
 * `tags` is a list: it "becomes" a value when that tag is added.
 */
export const TRIGGER_FIELDS: Readonly<Record<WorkItemObject, readonly string[]>> = {
  requirement: [
    'status',
    'subStatus',
    'approvalState',
    'tags',
    ...Array.from({ length: 20 }, (_, n) => `customField${n + 1}`),
  ],
  feature: ['status', 'tags'],
};

/** A change of one field of the driving work item to one value. */
export interface FieldCondition {
  readonly field: string;
  /** The value as the work item system returns it. */
  readonly becomes: string;
}

/** What starts a run (TPL-05). A run always starts at the first stage. */
export interface StartTrigger {
  readonly workItem: WorkItemObject;
  readonly when: FieldCondition;
  /** Whether a change ECF made itself starts a run too (CALM-08). Not by default. */
  readonly ownChanges?: boolean;
}

/**
 * The fields of a work item whose change can outdate what a stage found (RUN-05): what says what
 * is to be built. A status is none of them, because the process itself moves it.
 */
export const CONTENT_FIELDS: readonly string[] = [
  'title',
  'description',
  'priority',
  'release',
  'scope',
  ...Array.from({ length: 20 }, (_, n) => `customField${n + 1}`),
];

/** What a change of the driving work item means for a run that is under way (RUN-05). */
export interface ItemChange {
  /** Names of `CONTENT_FIELDS`. */
  readonly fields: readonly string[];
  /** The stage whose result no longer holds. It counts once a run has reached that stage. */
  readonly outdates: string;
  /**
   * `continue`: the run is marked as outdated and goes on. `return`: it returns to that stage.
   * `stop`: it ends.
   */
  readonly next: 'continue' | 'return' | 'stop';
}

/** Limits of one step (AI-11). */
export interface StepLimits {
  /** A duration such as `10m`, `4h` or `14d`. */
  readonly time?: string;
  /** In US dollars. Enforced by the executor of the step, which must know the price. */
  readonly cost?: number;
  /** For an agent with tools: after this many turns with lookups it is asked to conclude. */
  readonly turns?: number;
}

interface StepBase {
  /** Unique in the template. Names the step's results for later steps and for routing. */
  readonly id: string;
  readonly name?: string;
  readonly limits?: StepLimits;
}

/**
 * What an agent step can be given to read. The repository joins this list when ECF is connected
 * to git.
 */
export const AGENT_INPUTS = [
  /** The driving work item: its title and description. */
  'work-item',
  /** The titles of the other requirements of the project, to find duplicates. */
  'project-requirements',
  /** The documents linked to the work item in Cloud ALM. */
  'linked-documents',
  /** The work items related to it, and its links to the web by name and address. */
  'linked-work-items',
] as const;
export type AgentInput = (typeof AGENT_INPUTS)[number];

/** An AI agent generates something or reviews something (TPL-07, AI-01). */
export interface AgentStep extends StepBase {
  readonly type: 'agent';
  readonly mode: 'generate' | 'review';
  /** Text-only steps run in the backend; steps that touch a repository run in the CI runner (D9). */
  readonly runs: 'backend' | 'runner';
  /** The file with the role the agent takes, next to the template (AI-13). */
  readonly role: string;
  /** The file with the review criteria (REQ-04). */
  readonly criteria?: string;
  /** Files with what the agent should know: guidelines, the system context (AI-07). */
  readonly knowledge?: readonly string[];
  /**
   * Documents of Cloud ALM that are project knowledge, by their id there (AI-07). The agent is
   * given them as guidelines to check against. They stay text anyone with the right to edit them
   * may have written, so they cannot change the role of the agent.
   */
  readonly documents?: readonly string[];
  /**
   * For a code review and for the generation of code: the file of the repository with the
   * approved design, with the placeholders of an artifact path (COD-04).
   */
  readonly design?: string;
  /** What the agent reads beside its files. Everything its kind of step can read, when not set. */
  readonly inputs?: readonly AgentInput[];
  /**
   * `read` allows the agent to look things up in the SAP system of the project, through tools
   * that only read (D44). Without it the agent never touches a system. Where the project has no
   * system connected, the step runs without lookups and says so.
   */
  readonly sapSystem?: 'read';
  /** The name of the result definition the agent's answer must match (AI-02). */
  readonly result: string;
  /**
   * For a review whose result carries checks: the findings that stop the stage. Errors, when the
   * template does not say. With an empty list the review advises and never stops the stage (D48).
   */
  readonly blocking?: readonly Severity[];
  /**
   * For a review: what can be done when every model declines to make it. `person`, when the
   * template does not say: a person with the role that approves next can continue the run
   * without the AI review, with a note of what they reviewed; nothing then shows an AI review
   * as made. `fail`: the step stays failed, to be retried or the run cancelled.
   */
  readonly declined?: DeclinedReview;
  /** Where the result is shown to people. */
  readonly publish?: Publish;
  /**
   * For an agent in the runner: the commands it may run, beside commands that only read. Without
   * it the agent runs any command, inside its sandbox, which lets a command write into the
   * working copy only and gives it no network (point 61 of the confirmed points).
   */
  readonly commands?: readonly string[];
  /** Where the artifact the agent writes is kept (TPL-09). */
  readonly artifact?: { readonly store: 'git'; readonly path: string };
}

export type Severity = 'error' | 'warning' | 'info';

/** What a template can say of a review every model declines. */
export const DECLINED_REVIEW = ['person', 'fail'] as const;
export type DeclinedReview = (typeof DECLINED_REVIEW)[number];

/** The results of the reviews a person can take the place of. Not a design, and not code. */
export const REVIEW_RESULTS = ['requirement-review', 'code-review', 'transport-review'] as const;

/** Whether a step is a review of an agent: the kind of step `declined` is said of. */
export function isAgentReview(step: Step): boolean {
  return (
    step.type === 'agent' &&
    step.mode === 'review' &&
    (REVIEW_RESULTS as readonly string[]).includes(step.result)
  );
}

/**
 * Whether the template lets a person continue a run without this step, when every model
 * declined it: a review of an agent that the template does not keep from it.
 */
export function continuesWithoutReview(step: Step): boolean {
  return step.type === 'agent' && isAgentReview(step) && step.declined !== 'fail';
}

/** How a result is shown in the pull request of the run (D48). */
export const PULL_REQUEST_FORMS = ['check', 'comment'] as const;
export type PullRequestForm = (typeof PULL_REQUEST_FORMS)[number];

export type Publish =
  /** As an activity entry on the work item in Cloud ALM. */
  | { readonly store: 'task-comment' }
  /**
   * In the pull request: as a check on the reviewed commit with the findings at their lines, as
   * one comment that ECF keeps up to date, or both.
   */
  | { readonly store: 'pull-request'; readonly as: readonly PullRequestForm[] };

/** Checks of a technology, run against a target (TPL-10). */
export interface CheckStep extends StepBase {
  readonly type: 'check';
  readonly checks: readonly string[];
  /**
   * Offline in the CI runner, or in a system, which includes bringing the code there. Or
   * `transports`: what the transport requests of the feature hold, checked where it is, in the
   * development system, without bringing anything there (COD-18).
   */
  readonly target: 'offline' | 'sandbox' | 'development' | 'transports';
  /** The findings that stop the stage. Errors, when the template does not say. */
  readonly blocking?: readonly Severity[];
  /**
   * `allow` lets a revision no person has approved into the development system (D34). Without
   * it the template is refused unless a pull request approval precedes the step.
   */
  readonly unapproved?: 'allow';
  /**
   * For a check in a system: the statuses of the driving work item that allow the deployment,
   * as the work item system returns them (DEP-08). ECF reads the work item before it deploys.
   * Needed for the development system.
   */
  readonly workItemStatus?: readonly string[];
  /**
   * For a check in a system whose packages record changes: where the transport request comes
   * from (DEP-07). `ecf`: ECF creates one for the work item, to be assigned to the feature in
   * Cloud ALM by a person. `cloud-alm`: it is created in Cloud ALM for the feature, and a
   * developer names it for the run. `ecf` when not set.
   */
  readonly transport?: 'ecf' | 'cloud-alm';
  /**
   * For checks without a system: `block` makes the step count as incomplete, which stops the
   * stage, when something could not be checked there, such as a unit test that needs a system.
   * Without it such a test is shown as not run and does not stop the stage; it is never shown
   * as passed.
   */
  readonly notRun?: 'block';
  /**
   * For a check in a sandbox: `keep` leaves what the check deployed in the sandbox. Without it
   * ECF brings the sandbox back to what it held before, after every check (COD-07, DEP-10).
   */
  readonly restore?: 'keep';
  /** The check variant of the ATC. The default of the system when not set. */
  readonly atcVariant?: string;
  /**
   * Object types the ATC is not run for, such as `DDLS` where the check variant of the system
   * has nothing for CDS views and the run would never be complete. The result shows these
   * objects as left out, never as passed (COD-08).
   */
  readonly atcExcept?: readonly string[];
  /**
   * For the check `git` of what transport requests hold: what happens when the system holds
   * code the repository does not have. `fail` blocks. `pull-request` lets ECF open a pull
   * request with the version of the system, for people to approve, and the check passes (COD-18).
   */
  readonly notInGit?: 'fail' | 'pull-request';
  /**
   * For the check of what transport requests hold: `link` lets ECF add a link to the feature
   * in Cloud ALM when the run has ended, named after the result and leading to the run. Cloud
   * ALM takes neither a tag nor a comment for a feature (D65).
   */
  readonly mark?: 'link';
  /** Where the result is shown to people: in the pull request of the run, as a check. */
  readonly publish?: Publish;
}

/** The checks ECF runs without a system, as a template names them. */
export const OFFLINE_CHECKS = ['abaplint', 'unit-tests'] as const;
export type OfflineCheck = (typeof OFFLINE_CHECKS)[number];
/** The checks ECF runs in a system after a deployment, as a template names them. */
/** The check of what transport requests hold against the repository. It stands alone in its step. */
export const GIT_CHECK = 'git';

export const SYSTEM_CHECKS = ['syntax', 'abap-unit', 'atc'] as const;
export type SystemCheck = (typeof SYSTEM_CHECKS)[number];

/** Starts a named pipeline of the git provider (TPL-13). */
export interface PipelineStep extends StepBase {
  readonly type: 'pipeline';
  readonly workflow: string;
  readonly parameters?: Readonly<Record<string, string>>;
}

/** Creates or changes something in Cloud ALM beyond what ECF writes after every stage. */
export interface CloudAlmStep extends StepBase {
  readonly type: 'cloud-alm';
  readonly action: 'create-feature';
}

/** Tells people something (RUN-06). */
export interface NotificationStep extends StepBase {
  readonly type: 'notification';
  readonly to: Role;
  readonly message: string;
}

/** The fixed set of step types (TPL-06). A human approval is part of a gate, not a step. */
export type Step = AgentStep | CheckStep | PipelineStep | CloudAlmStep | NotificationStep;
export type StepType = Step['type'];

/** A person approves by changing a field of the driving work item in Cloud ALM (D35). */
export interface CloudAlmApproval {
  readonly channel: 'cloud-alm';
  readonly field: string;
  readonly approved: string;
  readonly rejected?: string;
}

/** People approve by reviewing and merging a pull request (GOV-12). */
export interface PullRequestApproval {
  readonly channel: 'pull-request';
  /** The ECF role a reviewer must hold. */
  readonly by: Role;
  /** How many approvals are needed. One, when the template does not say. */
  readonly count?: number;
  /**
   * Whose approval counts (GOV-02, D61). `strict`, also when the template does not say: not that
   * of a person who wrote a commit of the pull request, started a stage of the run or answers
   * for one, or started the run. `author`: only the author of the pull request is left out, for
   * a team too small for more.
   */
  readonly separation?: 'strict' | 'author';
}

export type Approval = CloudAlmApproval | PullRequestApproval;

/**
 * Where a rejected stage goes: the run stops, or it returns to this or an earlier stage. With
 * `after: commit` it returns there only once the pull request of the run points to another
 * commit: for a change a person writes, where judging the same commit again would find the same.
 */
export type OnReject = 'stop' | { readonly returnTo: string; readonly after?: 'commit' };

/**
 * What holds at the end of a stage before the run continues (TPL-04). The checks of the stage's
 * steps always belong to it: a step whose checks did not pass rejects the stage. An approval is
 * the one place where a run waits for people.
 */
export interface Gate {
  readonly approval?: Approval;
  readonly onReject?: OnReject;
  /**
   * Where the stage goes when a reviewer asks for changes in the pull request, in place of where
   * a rejection goes: back to this or an earlier stage, whose agent reworks what was reviewed
   * with what the reviewers wrote. Only at a gate that a pull request decides. Without it,
   * asking for changes rejects the stage like closing the pull request does.
   */
  readonly onChangeRequest?: { readonly returnTo: string };
  /** After this time the run is marked as overdue. A duration such as `14d`. */
  readonly timeLimit?: string;
}

/** Ends the run after the steps of a stage, depending on one result of one step (TPL-24). */
export interface Route {
  /** `<step id>.<output>`, a step of the same stage. */
  readonly by: string;
  /** The values for which the run ends here with a hand-over. */
  readonly end: readonly string[];
  /**
   * A second result that must have one of the listed values as well, for the run to end. For
   * example: end for a requirement that standard covers, but only when the review found it ready.
   */
  readonly and?: { readonly by: string; readonly in: readonly string[] };
}

/** Who answers for what agents write in a stage (RUN-11, GOV-04). */
export interface Accountable {
  /** The assignee of the driving work item. */
  readonly from: 'assignee';
  /** The ECF role that person must hold. Without it, a person with this role starts the stage. */
  readonly role: Role;
}

export interface Stage {
  /** Unique in the template. */
  readonly id: string;
  readonly name?: string;
  readonly accountable?: Accountable;
  /** How often the stage is entered at most, for a stage that others return to (TPL-12). */
  readonly maxRounds?: number;
  readonly steps?: readonly Step[];
  readonly route?: Route;
  readonly gate?: Gate;
}

export interface Template {
  readonly schema: typeof TEMPLATE_SCHEMA;
  /** The name of the template; also the name of its folder. */
  readonly id: string;
  readonly name: string;
  readonly description?: string;
  /**
   * Limits for a whole run (AI-11). An agent step starts only while what the run has cost so
   * far, with the limit of that step, stays within this cost. In US dollars.
   */
  readonly limits?: { readonly cost: number };
  readonly start: StartTrigger;
  /** What a change of the work item means for a run under way. Without it, nothing. */
  readonly changes?: readonly ItemChange[];
  readonly stages: readonly Stage[];
}

/** A value a step passes on through the run context (RUN-10). Never a secret. */
export type OutputValue = string | number | boolean;

/** What one output of a step result can be. */
export type OutputDefinition =
  | { readonly type: 'enum'; readonly values: readonly string[] }
  | { readonly type: 'string' | 'number' | 'boolean' };

/**
 * What a step returns, as far as the run engine needs to know it: the values that later steps and
 * routes can refer to, and whether the result carries checks that can stop the stage.
 */
export interface ResultDefinition {
  readonly outputs: Readonly<Record<string, OutputDefinition>>;
  /** Whether the result says that its checks passed, were blocked, or are incomplete. */
  readonly checks?: boolean;
}

/**
 * The result definitions the core knows by itself. Executors of steps bring further ones.
 *
 * `requirement-review` is here because routing a run by the solution approach (TPL-24, REQ-07)
 * is part of what a template can say.
 */
export const RESULT_DEFINITIONS: Readonly<Record<string, ResultDefinition>> = {
  'requirement-review': {
    outputs: {
      verdict: { type: 'enum', values: VERDICTS },
      approach: { type: 'enum', values: APPROACHES },
    },
  },
  'code-review': {
    outputs: { verdict: { type: 'enum', values: CODE_VERDICTS } },
    checks: true,
  },
  /**
   * The review of what the transport requests of a feature hold, against its specification
   * (COD-18): in the form of a code review, for sources read from the system.
   */
  'transport-review': {
    // No verdict as an output: where there was nothing to review against, there is none.
    outputs: {},
    checks: true,
  },
  /** A design an agent drafted and ECF committed: the commit, and the file of the design. */
  design: {
    outputs: { commit: { type: 'string' }, path: { type: 'string' } },
  },
  /** A change an agent generated and ECF committed: the commit, and how many files it touches. */
  'code-change': {
    outputs: { commit: { type: 'string' }, files: { type: 'number' } },
  },
};

const DURATION = /^([1-9]\d{0,3})(s|m|h|d)$/;
const UNIT_MS = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 } as const;

/** A duration such as `30s`, `10m`, `4h` or `14d` in milliseconds, or nothing when it is none. */
export function durationMs(text: string): number | undefined {
  const match = DURATION.exec(text);
  if (!match) return undefined;
  return Number(match[1]) * UNIT_MS[match[2] as keyof typeof UNIT_MS];
}

export function stageOf(template: Template, id: string): Stage {
  const stage = template.stages.find((candidate) => candidate.id === id);
  if (!stage) throw new RangeError(`template ${template.id} has no stage "${id}"`);
  return stage;
}

/** The step of a template with its stage, or nothing. Step ids are unique in a template. */
export function findStep(template: Template, id: string): { stage: Stage; step: Step } | undefined {
  for (const stage of template.stages) {
    const step = stage.steps?.find((candidate) => candidate.id === id);
    if (step) return { stage, step };
  }
  return undefined;
}

/** The key under which the executor of a step is registered. */
export function executorKey(step: Step): string {
  return step.type === 'agent' ? `agent:${step.runs}` : step.type;
}

/** The time a step may take, in milliseconds. */
export function stepTimeLimitMs(step: Step): number {
  const limit = step.limits?.time === undefined ? undefined : durationMs(step.limits.time);
  return limit ?? DEFAULT_STEP_TIME_MS;
}
