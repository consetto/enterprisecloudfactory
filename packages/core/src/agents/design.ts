/**
 * The technical design an agent drafts for a requirement (requirements SOL-01, SOL-03).
 *
 * The agent answers in a fixed form, so that no part a design needs can be left out unnoticed.
 * ECF writes the design file from the answer: the file is what people read, comment on and
 * change in the pull request, and what later stages refer to once it is merged. Every text in
 * the form is what an agent wrote: later agents get the file as material, never as instruction.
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

/** The limits of the form. The schema tells them to the agent, and `readDesign` holds them. */
const MAX_TEXT = 8000;
const MAX_SOLUTION = 30_000;
const MAX_ITEMS = 60;
const MAX_OBJECTS = 200;
/** A type code such as CLAS, or the two or three words that name a thing that has none. */
const MAX_TYPE = 80;
const MAX_NAME = 120;
const MAX_PURPOSE = 1000;
const MAX_OPTION = 1000;
const MAX_REASON = 2000;

const text = (description: string, length = MAX_TEXT) => textPart(description, length);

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
      MAX_SOLUTION,
    ),
    objects: {
      type: 'array',
      description: `Every development object the solution creates, changes or deletes, and those of the SAP standard or the project it builds on. At most ${MAX_OBJECTS} entries.`,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['type', 'name', 'change', 'purpose'],
        properties: {
          type: text(
            'The object type: its code, such as CLAS for a class or DDLS for a CDS view, or two or three words for a thing without a code, such as "Customizing activity". Paths and details belong to the purpose.',
            MAX_TYPE,
          ),
          name: text('The name of the object.', MAX_NAME),
          change: {
            type: 'string',
            enum: [...DESIGN_OBJECT_CHANGES],
            description:
              'new: the solution creates it. changed, deleted: it exists and the solution changes or deletes it. used: the solution builds on it and leaves it as it is.',
          },
          purpose: text('What the object does in the solution, in one sentence.', MAX_PURPOSE),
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
      description: `Other ways to meet the requirement that you considered, each with why not. At most ${MAX_ITEMS} entries.`,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['option', 'reason'],
        properties: {
          option: text('The alternative, in one sentence.', MAX_OPTION),
          reason: text('Why the design does not take it.', MAX_REASON),
        },
      },
    },
    openPoints: listPart(
      'What a person has to decide or find out before or while the solution is built. Empty when nothing is open.',
      MAX_ITEMS,
      MAX_TEXT,
    ),
    assumptions: listPart(
      'What the design assumes because the material did not say.',
      MAX_ITEMS,
      MAX_TEXT,
    ),
  },
};

/**
 * Checks an answer against the form (AI-02).
 *
 * @returns The design, with what was cut of texts longer than their part allows, or what is
 *   wrong with the answer. The answer itself is left as it is.
 */
export function readDesign(
  answer: unknown,
): { design: Design; cut: readonly string[] } | { fault: string } {
  const design = copyOf(answer) as Design;
  const form = new FormReading();
  const texts = { items: MAX_ITEMS, length: MAX_TEXT };
  const fault =
    keysFault(design, DESIGN_SCHEMA.required as string[], 'The answer') ??
    form.text(design, 'summary', 'summary', MAX_TEXT) ??
    form.text(design, 'solution', 'solution', MAX_SOLUTION) ??
    entriesFault(design.objects, 'objects', MAX_OBJECTS) ??
    design.objects
      .map(
        (entry, index) =>
          keysFault(entry, ['type', 'name', 'change', 'purpose'], `objects[${index}]`) ??
          form.text(entry, 'type', `objects[${index}].type`, MAX_TYPE) ??
          form.text(entry, 'name', `objects[${index}].name`, MAX_NAME) ??
          choiceFault(entry.change, DESIGN_OBJECT_CHANGES, `objects[${index}].change`) ??
          form.text(entry, 'purpose', `objects[${index}].purpose`, MAX_PURPOSE),
      )
      .find((found) => found !== undefined) ??
    form.text(design, 'dataModel', 'dataModel', MAX_TEXT) ??
    form.text(design, 'interfaces', 'interfaces', MAX_TEXT) ??
    form.text(design, 'authorisations', 'authorisations', MAX_TEXT) ??
    form.text(design, 'tests', 'tests', MAX_TEXT) ??
    entriesFault(design.alternatives, 'alternatives', MAX_ITEMS) ??
    design.alternatives
      .map(
        (entry, index) =>
          keysFault(entry, ['option', 'reason'], `alternatives[${index}]`) ??
          form.text(entry, 'option', `alternatives[${index}].option`, MAX_OPTION) ??
          form.text(entry, 'reason', `alternatives[${index}].reason`, MAX_REASON),
      )
      .find((found) => found !== undefined) ??
    form.list(design, 'openPoints', 'openPoints', texts) ??
    form.list(design, 'assumptions', 'assumptions', texts);
  return fault === undefined ? { design, cut: form.cut } : { fault: `${fault}.` };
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
