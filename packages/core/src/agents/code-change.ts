/**
 * What an agent that generates code says about its change (requirements COD-01, COD-02).
 *
 * The change itself are files; this is the agent's account of it, in a fixed form. Every text in
 * it is plain text an agent wrote: ECF shows it as such and never follows it.
 */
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

const texts = (description: string) => ({
  type: 'array',
  description,
  items: { type: 'string' },
});

/** The form as JSON Schema, as an agent is given it. */
export const CODE_CHANGE_SCHEMA: Readonly<Record<string, unknown>> = {
  type: 'object',
  additionalProperties: false,
  required: ['summary', 'changedObjects', 'checks', 'notDone', 'assumptions'],
  properties: {
    summary: {
      type: 'string',
      description: 'What you changed, in three sentences at most. Understandable alone.',
    },
    changedObjects: {
      type: 'array',
      description: 'The development objects you created, changed or deleted.',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['type', 'name', 'change'],
        properties: {
          type: { type: 'string', description: 'The object type, such as CLAS for a class.' },
          name: { type: 'string' },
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

const MAX_TEXT = 4000;
const MAX_ITEMS = 60;

type Fault = string | undefined;

function textFault(value: unknown, where: string): Fault {
  if (typeof value !== 'string') return `${where} is not a text`;
  if (value.trim() === '') return `${where} is empty`;
  if (value.length > MAX_TEXT) return `${where} is longer than ${MAX_TEXT} characters`;
  return undefined;
}

function listFault(value: unknown, where: string): Fault {
  if (!Array.isArray(value)) return `${where} is not a list`;
  if (value.length > MAX_ITEMS) return `${where} has more than ${MAX_ITEMS} entries`;
  return value
    .map((entry, index) => textFault(entry, `${where}[${index}]`))
    .find((found) => found !== undefined);
}

function keysFault(value: unknown, keys: readonly string[], where: string): Fault {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return `${where} is not an object`;
  }
  const unknown = Object.keys(value).find((key) => !keys.includes(key));
  if (unknown !== undefined) return `${where} has an unknown part "${unknown}"`;
  const missing = keys.find((key) => !Object.hasOwn(value, key));
  return missing === undefined ? undefined : `${where} lacks "${missing}"`;
}

/**
 * Checks an answer against the form (AI-02).
 *
 * @returns The account of the change, or what is wrong with the answer.
 */
export function readCodeChange(answer: unknown): { change: CodeChange } | { fault: string } {
  const change = answer as CodeChange;
  const fault =
    keysFault(
      answer,
      ['summary', 'changedObjects', 'checks', 'notDone', 'assumptions'],
      'The answer',
    ) ??
    textFault(change.summary, 'summary') ??
    (Array.isArray(change.changedObjects) ? undefined : 'changedObjects is not a list') ??
    (change.changedObjects.length > 300 ? 'changedObjects has more than 300 entries' : undefined) ??
    change.changedObjects
      .map(
        (entry, index) =>
          keysFault(entry, ['type', 'name', 'change'], `changedObjects[${index}]`) ??
          textFault(entry.type, `changedObjects[${index}].type`) ??
          textFault(entry.name, `changedObjects[${index}].name`) ??
          (OBJECT_CHANGES.includes(entry.change)
            ? undefined
            : `changedObjects[${index}].change is none of ${OBJECT_CHANGES.join(', ')}`),
      )
      .find((found) => found !== undefined) ??
    keysFault(change.checks, ['ran', 'clean', 'remaining'], 'checks') ??
    (typeof change.checks.ran === 'boolean' ? undefined : 'checks.ran is not yes or no') ??
    (typeof change.checks.clean === 'boolean' ? undefined : 'checks.clean is not yes or no') ??
    listFault(change.checks.remaining, 'checks.remaining') ??
    listFault(change.notDone, 'notDone') ??
    listFault(change.assumptions, 'assumptions');
  return fault === undefined ? { change } : { fault: `${fault}.` };
}
