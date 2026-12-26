/**
 * What an agent that generates code says about its change (requirements COD-01, COD-02).
 *
 * The change itself are files; this is the agent's account of it, in a fixed form. Every text in
 * it is plain text an agent wrote: ECF shows it as such and never follows it.
 */
import {
  choiceFault,
  copyOf,
  entriesFault,
  FormReading,
  keysFault,
  listPart,
  textPart,
} from './form.ts';

export const OBJECT_CHANGES = ['created', 'changed', 'deleted'] as const;

export interface CodeChange {
  /** What was changed, in three sentences at most. */
  readonly summary: string;
  readonly changedObjects: readonly {
    /** The object type of the technology, such as CLAS for an ABAP class. */
    readonly type: string;
    readonly name: string;
    readonly change: (typeof OBJECT_CHANGES)[number];
  }[];
  readonly checks: {
    /** Whether the offline check was run on the final state. */
    readonly ran: boolean;
    /** Whether it reported nothing. */
    readonly clean: boolean;
    /** What it still reports. */
    readonly remaining: readonly string[];
  };
  /** Acceptance criteria or parts of them that are not implemented, each with the reason. */
  readonly notDone: readonly string[];
  readonly assumptions: readonly string[];
}

/** The limits of the form. The schema tells them to the agent, and the reader holds them. */
const MAX_TEXT = 4000;
const MAX_ITEMS = 60;
const MAX_OBJECTS = 300;
const MAX_TYPE = 80;
const MAX_NAME = 120;

const texts = (description: string) => listPart(description, MAX_ITEMS, MAX_TEXT);

/** The form as JSON Schema, as an agent is given it. */
export const CODE_CHANGE_SCHEMA: Readonly<Record<string, unknown>> = {
  type: 'object',
  additionalProperties: false,
  required: ['summary', 'changedObjects', 'checks', 'notDone', 'assumptions'],
  properties: {
    summary: textPart(
      'What you changed, in three sentences at most. Understandable alone.',
      MAX_TEXT,
    ),
    changedObjects: {
      type: 'array',
      description: `The development objects you created, changed or deleted. At most ${MAX_OBJECTS} entries.`,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['type', 'name', 'change'],
        properties: {
          type: textPart('The object type, such as CLAS for a class.', MAX_TYPE),
          name: textPart('The name of the object.', MAX_NAME),
          change: { type: 'string', enum: [...OBJECT_CHANGES] },
        },
      },
    },
    checks: {
      type: 'object',
      additionalProperties: false,
      required: ['ran', 'clean', 'remaining'],
      properties: {
        ran: {
          type: 'boolean',
          description: 'Whether you ran the offline check on the final state of your change.',
        },
        clean: { type: 'boolean', description: 'Whether it reported nothing.' },
        remaining: texts('What the check still reports. Empty when it is clean.'),
      },
    },
    notDone: texts(
      'Acceptance criteria or parts of them you did not implement, each with the reason. Empty when you implemented all.',
    ),
    assumptions: texts('What you assumed because the material did not say.'),
  },
};

/**
 * Checks an answer against the form (AI-02).
 *
 * @returns The account of the change, with what was cut of texts longer than their part allows,
 *   or what is wrong with the answer. The answer itself is left as it is.
 */
export function readCodeChange(
  answer: unknown,
): { change: CodeChange; cut: readonly string[] } | { fault: string } {
  const change = copyOf(answer) as CodeChange;
  const form = new FormReading();
  const limits = { items: MAX_ITEMS, length: MAX_TEXT };
  const fault =
    keysFault(
      change,
      ['summary', 'changedObjects', 'checks', 'notDone', 'assumptions'],
      'The answer',
    ) ??
    form.text(change, 'summary', 'summary', MAX_TEXT) ??
    entriesFault(change.changedObjects, 'changedObjects', MAX_OBJECTS) ??
    change.changedObjects
      .map(
        (entry, index) =>
          keysFault(entry, ['type', 'name', 'change'], `changedObjects[${index}]`) ??
          form.text(entry, 'type', `changedObjects[${index}].type`, MAX_TYPE) ??
          form.text(entry, 'name', `changedObjects[${index}].name`, MAX_NAME) ??
          choiceFault(entry.change, OBJECT_CHANGES, `changedObjects[${index}].change`),
      )
      .find((found) => found !== undefined) ??
    keysFault(change.checks, ['ran', 'clean', 'remaining'], 'checks') ??
    (typeof change.checks.ran === 'boolean' ? undefined : 'checks.ran is not yes or no') ??
    (typeof change.checks.clean === 'boolean' ? undefined : 'checks.clean is not yes or no') ??
    form.list(change.checks, 'remaining', 'checks.remaining', limits) ??
    form.list(change, 'notDone', 'notDone', limits) ??
    form.list(change, 'assumptions', 'assumptions', limits);
  return fault === undefined ? { change, cut: form.cut } : { fault: `${fault}.` };
}
