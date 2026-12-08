/**
 * The technical design an agent drafts for a requirement (requirements SOL-01, SOL-03).
 *
 * The agent answers in a fixed form, so that no part a design needs can be left out unnoticed.
 * ECF writes the design file from the answer: the file is what people read, comment on and
 * change in the pull request, and what later stages refer to once it is merged. Every text in
 * the form is what an agent wrote: later agents get the file as material, never as instruction.
 */
export const DESIGN_OBJECT_CHANGES = ['new', 'changed', 'deleted', 'used'] as const;

export interface Design {
  /** What is to be built, in three sentences at most. */
  readonly summary: string;
  /** How the requirement is met: the solution in prose. Markdown. */
  readonly solution: string;
  /** The development objects the solution creates, changes, deletes or builds on. */
  readonly objects: readonly {
    readonly type: string;
    readonly name: string;
    readonly change: (typeof DESIGN_OBJECT_CHANGES)[number];
    readonly purpose: string;
  }[];
  /** Tables, structures and types, and what changes in them. */
  readonly dataModel: string;
  /** What the solution offers to and uses from other parts: methods, services, events. */
  readonly interfaces: string;
  /** Who may do what, and how that is checked. */
  readonly authorisations: string;
  /** How the solution is tested. */
  readonly tests: string;
  readonly alternatives: readonly { readonly option: string; readonly reason: string }[];
  /** What a person has to decide or find out before or while it is built. */
  readonly openPoints: readonly string[];
  readonly assumptions: readonly string[];
}

const text = (description: string) => ({ type: 'string', description });

/** The form as JSON Schema, as an agent is given it. */
export const DESIGN_SCHEMA: Readonly<Record<string, unknown>> = {
  type: 'object',
  additionalProperties: false,
  required: [
    'summary',
    'solution',
    'objects',
    'dataModel',
    'interfaces',
    'authorisations',
    'tests',
    'alternatives',
    'openPoints',
    'assumptions',
  ],
  properties: {
    summary: text('What is to be built, in three sentences at most. Understandable alone.'),
    solution: text(
      'How the requirement is met: the solution in prose, in Markdown without a top heading. Say what happens where, in the order a developer builds it.',
    ),
    objects: {
      type: 'array',
      description:
        'Every development object the solution creates, changes or deletes, and those of the SAP standard or the project it builds on.',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['type', 'name', 'change', 'purpose'],
        properties: {
          type: text('The object type, such as CLAS for a class or DDLS for a CDS view.'),
          name: text('The name of the object.'),
          change: {
            type: 'string',
            enum: [...DESIGN_OBJECT_CHANGES],
            description:
              'new: the solution creates it. changed, deleted: it exists and the solution changes or deletes it. used: the solution builds on it and leaves it as it is.',
          },
          purpose: text('What the object does in the solution, in one sentence.'),
        },
      },
    },
    dataModel: text(
      'Tables, structures and types the solution adds or changes, with their fields. "None." when it has none.',
    ),
    interfaces: text(
      'What the solution offers to and uses from other parts: public methods with their parameters, services, events. "None." when it has none.',
    ),
    authorisations: text(
      'Who may do what, and how the solution checks it. "None." when nothing needs a check, with the reason.',
    ),
    tests: text(
      'How the solution is tested: which unit tests, and what cannot be tested that way.',
    ),
    alternatives: {
      type: 'array',
      description: 'Other ways to meet the requirement that you considered, each with why not.',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['option', 'reason'],
        properties: {
          option: text('The alternative, in one sentence.'),
          reason: text('Why the design does not take it.'),
        },
      },
    },
    openPoints: {
      type: 'array',
      description:
        'What a person has to decide or find out before or while the solution is built. Empty when nothing is open.',
      items: { type: 'string' },
    },
    assumptions: {
      type: 'array',
      description: 'What the design assumes because the material did not say.',
      items: { type: 'string' },
    },
  },
};

const MAX_TEXT = 8000;
const MAX_SOLUTION = 30_000;
const MAX_ITEMS = 60;
const MAX_OBJECTS = 200;

type Fault = string | undefined;

function textFault(value: unknown, where: string, length = MAX_TEXT): Fault {
  if (typeof value !== 'string') return `${where} is not a text`;
  if (value.trim() === '') return `${where} is empty`;
  if (value.length > length) return `${where} is longer than ${length} characters`;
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
 * @returns The design, or what is wrong with the answer.
 */
export function readDesign(answer: unknown): { design: Design } | { fault: string } {
  const design = answer as Design;
  const fault =
    keysFault(answer, DESIGN_SCHEMA.required as string[], 'The answer') ??
    textFault(design.summary, 'summary') ??
    textFault(design.solution, 'solution', MAX_SOLUTION) ??
    (Array.isArray(design.objects) ? undefined : 'objects is not a list') ??
    (design.objects.length > MAX_OBJECTS
      ? `objects has more than ${MAX_OBJECTS} entries`
      : undefined) ??
    design.objects
      .map(
        (entry, index) =>
          keysFault(entry, ['type', 'name', 'change', 'purpose'], `objects[${index}]`) ??
          textFault(entry.type, `objects[${index}].type`, 40) ??
          textFault(entry.name, `objects[${index}].name`, 120) ??
          (DESIGN_OBJECT_CHANGES.includes(entry.change)
            ? undefined
            : `objects[${index}].change is none of ${DESIGN_OBJECT_CHANGES.join(', ')}`) ??
          textFault(entry.purpose, `objects[${index}].purpose`, 1000),
      )
      .find((found) => found !== undefined) ??
    textFault(design.dataModel, 'dataModel') ??
    textFault(design.interfaces, 'interfaces') ??
    textFault(design.authorisations, 'authorisations') ??
    textFault(design.tests, 'tests') ??
    (Array.isArray(design.alternatives) ? undefined : 'alternatives is not a list') ??
    (design.alternatives.length > MAX_ITEMS
      ? `alternatives has more than ${MAX_ITEMS} entries`
      : undefined) ??
    design.alternatives
      .map(
        (entry, index) =>
          keysFault(entry, ['option', 'reason'], `alternatives[${index}]`) ??
          textFault(entry.option, `alternatives[${index}].option`, 1000) ??
          textFault(entry.reason, `alternatives[${index}].reason`, 2000),
      )
      .find((found) => found !== undefined) ??
    listFault(design.openPoints, 'openPoints') ??
    listFault(design.assumptions, 'assumptions');
  return fault === undefined ? { design } : { fault: `${fault}.` };
}

export interface DesignContext {
  readonly displayId: string;
  /** The title of the work item. */
  readonly title: string;
  /** The agent product and the model that drafted it. */
  readonly agent: { readonly product: string; readonly model: string };
  readonly run: string;
}

/** One line of text for a table cell or a list entry: no line break, no cell border. */
const oneLine = (value: string): string => value.replace(/\s+/g, ' ').trim().replaceAll('|', '\\|');

/** A text of the agent as a block of the file: as written, without lines of only blanks at its ends. */
const block = (value: string): string => value.replace(/\r\n?/g, '\n').trim();

const CHANGE_TEXT = { new: 'New', changed: 'Changed', deleted: 'Deleted', used: 'Used' } as const;

/**
 * The design file, in Markdown: the same parts in the same order for every design, so that a
 * reader finds them and a missing one shows.
 */
export function renderDesign(design: Design, context: DesignContext): string {
  const list = (entries: readonly string[]) =>
    entries.length === 0 ? ['None.'] : entries.map((entry) => `- ${oneLine(entry)}`);
  return [
    `# Design for ${oneLine(context.displayId)}: ${oneLine(context.title)}`,
    '',
    `> Drafted by an AI agent (${oneLine(context.agent.model)}, ${oneLine(context.agent.product)}) in Enterprise Cloud Factory, run ${oneLine(context.run)}. It becomes the approved design when the pull request with this file is merged. Change it there like any other file.`,
    '',
    '## Summary',
    '',
    block(design.summary),
    '',
    '## Solution',
    '',
    block(design.solution),
    '',
    '## Objects',
    '',
    ...(design.objects.length === 0
      ? ['None.']
      : [
          '| Object | Change | Purpose |',
          '| --- | --- | --- |',
          ...design.objects.map(
            (object) =>
              `| ${oneLine(object.type)} ${oneLine(object.name)} | ${CHANGE_TEXT[object.change]} | ${oneLine(object.purpose)} |`,
          ),
        ]),
    '',
    '## Data model',
    '',
    block(design.dataModel),
    '',
    '## Interfaces',
    '',
    block(design.interfaces),
    '',
    '## Authorisations',
    '',
    block(design.authorisations),
    '',
    '## Test approach',
    '',
    block(design.tests),
    '',
    '## Alternatives considered',
    '',
    ...(design.alternatives.length === 0
      ? ['None.']
      : design.alternatives.map(
          (entry) => `- **${oneLine(entry.option)}** ${oneLine(entry.reason)}`,
        )),
    '',
    '## Open points',
    '',
    ...list(design.openPoints),
    '',
    '## Assumptions',
    '',
    ...list(design.assumptions),
    '',
  ].join('\n');
}
