/**
 * What ECF and the step program in a CI job tell each other (architecture, sections 5.3 and 7.4).
 *
 * ECF sends a task: the role, the request, the form of the answer and the limits. The step
 * program returns a result: how the run of the agent ended, the answer, and the files the agent
 * changed, each with its whole new content. ECF checks that change against its rules and commits
 * it; the agent and the job never write to the repository.
 *
 * This file depends on nothing but Node. It is copied beside the pinned workflow with the rest of
 * the step program, and the backend imports it from this package.
 */
import { gunzipSync, gzipSync } from 'node:zlib';

export const TASK_SCHEMA = 'ecf/agent-task/v1';
export const RESULT_SCHEMA = 'ecf/step-result/v1';

/** The name of the file with the result, and of the artifact that carries it. */
export const RESULT_FILE = 'result.json';
export const TRANSCRIPT_FILE = 'transcript.jsonl';
export const RESULT_ARTIFACT = 'ecf-result';

/** A CI system takes this many characters as the input of a pipeline, all inputs together. */
export const MAX_ENCODED_TASK = 60_000;
/** The unpacked task is refused beyond this size, whatever its packed size says. */
const MAX_TASK_BYTES = 4 * 1024 * 1024;

/** The most a change may hold for the step program to return it. ECF's own rules are narrower. */
export const MAX_CHANGED_FILES = 300;
export const MAX_CHANGE_BYTES = 4 * 1024 * 1024;
/** The patch is evidence for people. It is cut at this length. */
export const MAX_PATCH_CHARACTERS = 400_000;

export interface AgentTask {
  readonly schema: typeof TASK_SCHEMA;
  /** Names the attempt of the step of the run this task is for. Returned with the result. */
  readonly key: string;
  readonly model: string;
  /**
   * The address of the model ECF expects the job to use, when it is not the one of the agent
   * product. The job has its own from the pipeline, and does not start with another.
   */
  readonly endpoint?: string;
  /** The role of the agent, from the template version of the run. */
  readonly role: string;
  /** What the agent is asked to do, with the material it works from. */
  readonly prompt: string;
  /** The JSON Schema the answer of the agent must match. */
  readonly form: Readonly<Record<string, unknown>>;
  /**
   * The commands the agent may run, beside commands that only read. Nothing means: any command,
   * inside the sandbox.
   */
  readonly commands: readonly string[] | null;
  readonly limits: {
    readonly turns: number;
    /** In US dollars. */
    readonly cost: number;
    readonly seconds: number;
  };
}

/** How a run of the agent ended. Only `completed` returns a change. */
export const RUN_STATES = [
  'completed',
  'turn-limit',
  'cost-limit',
  'time-limit',
  /** The sandbox could not be started; the agent was not started either. */
  'no-sandbox',
  /** The sandbox was on and commands failed in it, or something outside the working copy changed. */
  'sandbox-broken',
  /** The model endpoint refused or could not be reached. */
  'model-error',
  /** The agent ended without an answer in the form. */
  'invalid-result',
  'failed',
] as const;
export type RunState = (typeof RUN_STATES)[number];

/** One file as the change leaves it: its whole new content, or nothing when it is removed. */
export interface ChangedFile {
  readonly path: string;
  readonly content: string | null;
}

export interface StepRunResult {
  readonly schema: typeof RESULT_SCHEMA;
  readonly key: string;
  readonly state: RunState;
  /** Why the run did not complete, in one sentence. Nothing for a completed run. */
  readonly reason: string | null;
  /** The commit the agent worked on. */
  readonly head: string;
  readonly agent: {
    readonly product: string;
    readonly version: string;
    readonly model: string;
    /** The address of the model, when it is not the one of the agent product. */
    readonly endpoint?: string;
  };
  /** The answer of the agent in the form of the task. Whether it fits, ECF checks. */
  readonly form: unknown;
  /** The files that differ from the commit. Empty unless the run completed. */
  readonly changes: readonly ChangedFile[];
  /** Changed files that are no text: ECF takes no such file. */
  readonly binary: readonly string[];
  /** The change as a patch, for people. Also what a run that did not complete left behind. */
  readonly patch: string;
  readonly patchCut: boolean;
  readonly usage: {
    readonly turns: number;
    /** The estimate of the agent product, in US dollars. */
    readonly cost: number;
    readonly seconds: number;
    readonly inputTokens: number;
    readonly outputTokens: number;
  };
  /** How many actions of the agent were refused for lack of a permission. */
  readonly denials: number;
  /** What the step program noticed and a person should know. */
  readonly notes: readonly string[];
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const isText = (value: unknown): value is string => typeof value === 'string';
const isCount = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0;

/** What is wrong with a task, or nothing. */
function taskFault(task: unknown): string | undefined {
  if (!isRecord(task)) return 'The task is not an object';
  if (task.schema !== TASK_SCHEMA) return `The task is not of the form ${TASK_SCHEMA}`;
  for (const name of ['key', 'model', 'role', 'prompt']) {
    if (!isText(task[name]) || task[name] === '') return `The task lacks "${name}"`;
  }
  if (!/^[\w.:-]{1,200}$/.test(task.model as string))
    return 'The model of the task is no model name';
  if (task.endpoint !== undefined && !isText(task.endpoint)) {
    return 'The model address of the task is no text';
  }
  if (!isRecord(task.form)) return 'The task lacks the form of the answer';
  if (
    task.commands !== null &&
    !(Array.isArray(task.commands) && task.commands.every((entry) => isText(entry) && entry !== ''))
  ) {
    return 'The commands of the task are no list of commands';
  }
  const limits = task.limits;
  if (!isRecord(limits)) return 'The task lacks limits';
  if (!Number.isInteger(limits.turns) || (limits.turns as number) < 1) {
    return 'The turn limit of the task is no number of turns';
  }
  if (!isCount(limits.cost) || limits.cost === 0) return 'The cost limit of the task is no amount';
  if (!Number.isInteger(limits.seconds) || (limits.seconds as number) < 1) {
    return 'The time limit of the task is no number of seconds';
  }
  return undefined;
}

/**
 * The task as one text a CI system takes as the input of a pipeline: packed, then in base64.
 *
 * @throws When the task is too large for an input even when packed.
 */
export function encodeTask(task: AgentTask): string {
  const fault = taskFault(task);
  if (fault !== undefined) throw new Error(`${fault}.`);
  const encoded = gzipSync(Buffer.from(JSON.stringify(task), 'utf8'), { level: 9 }).toString(
    'base64',
  );
  if (encoded.length > MAX_ENCODED_TASK) {
    throw new RangeError(
      `The task is too large to hand to a pipeline: ${encoded.length} characters packed, ${MAX_ENCODED_TASK} are possible.`,
    );
  }
  return encoded;
}

/** @throws When the text is no task. */
export function decodeTask(encoded: string): AgentTask {
  let task: unknown;
  try {
    const bytes = gunzipSync(Buffer.from(encoded, 'base64'), { maxOutputLength: MAX_TASK_BYTES });
    task = JSON.parse(bytes.toString('utf8'));
  } catch {
    throw new Error('The task cannot be read: it is not packed JSON, or it is too large.');
  }
  const fault = taskFault(task);
  if (fault !== undefined) throw new Error(`${fault}.`);
  return task as AgentTask;
}

/**
 * Checks what a job returned against the form of a result. The job is not trusted to have
 * written it well: everything ECF uses of it is checked here.
 *
 * @returns The result, or what is wrong with it.
 */
export function readStepRunResult(value: unknown): { result: StepRunResult } | { fault: string } {
  const fault = ((): string | undefined => {
    if (!isRecord(value)) return 'It is not an object';
    if (value.schema !== RESULT_SCHEMA) return `It is not of the form ${RESULT_SCHEMA}`;
    if (!isText(value.key) || value.key === '') return 'It names no step';
    if (!isText(value.state) || !(RUN_STATES as readonly string[]).includes(value.state)) {
      return 'It does not say how the run ended';
    }
    if (value.reason !== null && !isText(value.reason)) return 'Its reason is no text';
    if (!isText(value.head) || !/^[0-9a-f]{40,64}$/.test(value.head)) return 'It names no commit';
    const agent = value.agent;
    if (
      !isRecord(agent) ||
      !isText(agent.product) ||
      !isText(agent.version) ||
      !isText(agent.model) ||
      (agent.endpoint !== undefined && !isText(agent.endpoint))
    ) {
      return 'It does not name the agent product, its version and the model';
    }
    if (!Array.isArray(value.changes)) return 'Its changes are no list';
    if (value.changes.length > MAX_CHANGED_FILES) {
      return `It changes more than ${MAX_CHANGED_FILES} files`;
    }
    let bytes = 0;
    const seen = new Set<string>();
    for (const change of value.changes as unknown[]) {
      if (!isRecord(change) || !isText(change.path) || change.path === '') {
        return 'A change names no file';
      }
      if (change.content !== null && !isText(change.content)) {
        return `The change of ${change.path} has no content`;
      }
      if (seen.has(change.path)) return `It changes ${change.path} twice`;
      seen.add(change.path);
      bytes += Buffer.byteLength(change.content ?? '', 'utf8');
    }
    if (bytes > MAX_CHANGE_BYTES) return `Its changes are larger than ${MAX_CHANGE_BYTES} bytes`;
    if (!Array.isArray(value.binary) || !value.binary.every(isText)) {
      return 'Its files that are no text are no list of paths';
    }
    if (!isText(value.patch) || value.patch.length > MAX_PATCH_CHARACTERS + 200) {
      return 'Its patch is no text, or too long';
    }
    if (typeof value.patchCut !== 'boolean') return 'It does not say whether the patch was cut';
    const usage = value.usage;
    if (
      !isRecord(usage) ||
      !['turns', 'cost', 'seconds', 'inputTokens', 'outputTokens'].every((name) =>
        isCount(usage[name]),
      )
    ) {
      return 'It does not say what the run used';
    }
    if (!isCount(value.denials)) return 'It does not count the refused actions';
    if (!Array.isArray(value.notes) || !value.notes.every(isText)) return 'Its notes are no texts';
    if (value.state !== 'completed' && (value.changes.length > 0 || value.reason === null)) {
      return 'A run that did not complete returns no change, and says why it did not';
    }
    return undefined;
  })();
  return fault === undefined ? { result: value as StepRunResult } : { fault: `${fault}.` };
}

// --- Unit tests without a system ---------------------------------------------------------------

export const CHECK_TASK_SCHEMA = 'ecf/check-task/v1';
export const CHECK_RESULT_SCHEMA = 'ecf/check-result/v1';

/** The most tests a result may hold. */
export const MAX_UNIT_TESTS = 5000;

/** What ECF asks of a job that runs the ABAP Unit tests of a revision without an SAP system. */
export interface CheckTask {
  readonly schema: typeof CHECK_TASK_SCHEMA;
  /** Names the attempt of the step of the run this task is for. Returned with the result. */
  readonly key: string;
  /** The folder of the repository that holds the development objects, such as `src`. */
  readonly folder: string;
  readonly seconds: number;
}

export const TEST_STATES = ['passed', 'failed', 'not-run'] as const;

/** One test method, and how it went. */
export interface UnitTest {
  /** The global class the test belongs to, as the system names it. */
  readonly object: string;
  /** The file with the test, as the repository names it. */
  readonly file: string;
  /** The local test class and its method. */
  readonly testClass: string;
  readonly method: string;
  /**
   * `failed`: an assertion did not hold, or the test raised an exception. `not-run`: the test
   * needs something only an SAP system has; `message` says what.
   */
  readonly state: (typeof TEST_STATES)[number];
  readonly message: string | null;
}

export interface CheckRunResult {
  readonly schema: typeof CHECK_RESULT_SCHEMA;
  readonly key: string;
  /** The commit whose tests ran. */
  readonly head: string;
  /** What ran the tests, with its version. */
  readonly tool: string;
  readonly tests: readonly UnitTest[];
  /** Why no test ran, or not all: for people, one sentence each. */
  readonly notRun: readonly string[];
  readonly seconds: number;
}

function checkTaskFault(task: unknown): string | undefined {
  if (!isRecord(task)) return 'The task is not an object';
  if (task.schema !== CHECK_TASK_SCHEMA) return `The task is not of the form ${CHECK_TASK_SCHEMA}`;
  if (!isText(task.key) || task.key === '') return 'The task lacks "key"';
  if (
    !isText(task.folder) ||
    !/^[\w.-]+(\/[\w.-]+)*$/.test(task.folder) ||
    task.folder.includes('..')
  ) {
    return 'The folder of the task is no folder of a repository';
  }
  if (!Number.isInteger(task.seconds) || (task.seconds as number) < 1) {
    return 'The time limit of the task is no number of seconds';
  }
  return undefined;
}

/** @throws When the task is none. */
export function encodeCheckTask(task: CheckTask): string {
  const fault = checkTaskFault(task);
  if (fault !== undefined) throw new Error(`${fault}.`);
  return gzipSync(Buffer.from(JSON.stringify(task), 'utf8')).toString('base64');
}

/** @throws When the text is no task. */
export function decodeCheckTask(encoded: string): CheckTask {
  let task: unknown;
  try {
    const bytes = gunzipSync(Buffer.from(encoded, 'base64'), { maxOutputLength: 64 * 1024 });
    task = JSON.parse(bytes.toString('utf8'));
  } catch {
    throw new Error('The task cannot be read: it is not packed JSON, or it is too large.');
  }
  const fault = checkTaskFault(task);
  if (fault !== undefined) throw new Error(`${fault}.`);
  return task as CheckTask;
}

/**
 * Checks what a job returned against the form of a result of unit tests. The job ran code of
 * the change: nothing it wrote is trusted before it is checked here.
 */
export function readCheckRunResult(value: unknown): { result: CheckRunResult } | { fault: string } {
  const fault = ((): string | undefined => {
    if (!isRecord(value)) return 'It is not an object';
    if (value.schema !== CHECK_RESULT_SCHEMA) return `It is not of the form ${CHECK_RESULT_SCHEMA}`;
    if (!isText(value.key) || value.key === '') return 'It names no step';
    if (!isText(value.head) || !/^[0-9a-f]{40,64}$/.test(value.head)) return 'It names no commit';
    if (!isText(value.tool) || value.tool.length > 200) return 'It does not say what ran the tests';
    if (!isCount(value.seconds)) return 'It does not say how long the tests took';
    if (!Array.isArray(value.notRun) || !value.notRun.every(isText) || value.notRun.length > 200) {
      return 'What it could not run is no list of sentences';
    }
    if (!Array.isArray(value.tests)) return 'Its tests are no list';
    if (value.tests.length > MAX_UNIT_TESTS) return `It holds more than ${MAX_UNIT_TESTS} tests`;
    for (const test of value.tests as unknown[]) {
      if (!isRecord(test)) return 'A test is not an object';
      for (const name of ['object', 'file', 'testClass', 'method']) {
        if (!isText(test[name]) || test[name] === '' || (test[name] as string).length > 300) {
          return `A test lacks "${name}"`;
        }
      }
      if (!isText(test.state) || !(TEST_STATES as readonly string[]).includes(test.state)) {
        return `The test ${String(test.method)} does not say how it went`;
      }
      if (test.message !== null && (!isText(test.message) || test.message.length > 4000)) {
        return `The message of the test ${String(test.method)} is no text, or too long`;
      }
      if (test.state !== 'passed' && test.message === null) {
        return `The test ${String(test.method)} did not pass and does not say why`;
      }
    }
    return undefined;
  })();
  return fault === undefined ? { result: value as CheckRunResult } : { fault: `${fault}.` };
}
