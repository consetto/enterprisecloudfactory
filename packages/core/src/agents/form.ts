/**
 * What the forms of the agents share (AI-02): how an answer is checked against its form, and how
 * the limits of a form are told to the agent that fills it in.
 *
 * Two kinds of fault are kept apart. A fault of structure, such as a part that is missing or
 * empty, a value that is none of the allowed ones, or a list with more entries than the form
 * takes, makes the answer unusable: the agent can be asked once more, and otherwise the step
 * fails. A text that is longer than its part allows is no such fault: it is cut, the cut is
 * noted for the record, and the answer is used. An answer that was paid for is never thrown
 * away for its length alone.
 */

export type Fault = string | undefined;

/** The sentence that tells an agent the limit of a text, in the description of its part. */
export const atMost = (length: number): string => `At most ${length} characters.`;

/** The same for a list of texts. */
export const atMostEntries = (items: number, length: number): string =>
  `At most ${items} entries, each at most ${length} characters.`;

/** A text part of a form, with its limit said where the agent reads what the part is for. */
export const textPart = (description: string, length: number) => ({
  type: 'string',
  description: `${description} ${atMost(length)}`,
});

/** A list of texts, with its limits said in its description. */
export const listPart = (description: string, items: number, length: number) => ({
  type: 'array',
  description: `${description} ${atMostEntries(items, length)}`,
  items: { type: 'string' },
});

/** Below this a part is one line or a cell, and a cut shows as an ellipsis. */
const SHORT = 400;

/** A text within a length. What is left out is said at its end, where a reader sees it. */
function cutTo(value: string, length: number): string {
  const end =
    length < SHORT
      ? '…'
      : `\n[cut by ECF: the text had ${value.length} characters, and this part holds ${length}]`;
  let kept = value.slice(0, Math.max(0, length - end.length));
  // Not half of a character that takes two code units.
  const last = kept.charCodeAt(kept.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) kept = kept.slice(0, -1);
  return `${kept.trimEnd()}${end}`;
}

/** Whether a value is an object with exactly these parts. */
export function keysFault(value: unknown, keys: readonly string[], where: string): Fault {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return `${where} is not an object`;
  }
  const unknown = Object.keys(value).find((key) => !keys.includes(key));
  if (unknown !== undefined) return `${where} has an unknown part "${unknown}"`;
  const missing = keys.find((key) => !Object.hasOwn(value, key));
  return missing === undefined ? undefined : `${where} lacks "${missing}"`;
}

/** Whether a value is one of the allowed ones. */
export function choiceFault(value: unknown, values: readonly string[], where: string): Fault {
  return typeof value === 'string' && values.includes(value)
    ? undefined
    : `${where} is none of ${values.join(', ')}`;
}

/** Whether a value is a list with no more entries than the form takes. */
export function entriesFault(value: unknown, where: string, items: number): Fault {
  if (!Array.isArray(value)) return `${where} is not a list`;
  return value.length > items ? `${where} has more than ${items} entries` : undefined;
}

/**
 * One reading of an answer. The texts are checked in the answer itself, which is changed where
 * one is cut: hand it a copy.
 */
export class FormReading {
  /** What was cut, each as a sentence for the record of the invocation. */
  readonly cut: string[] = [];

  /**
   * A text that has to be there. One longer than its part allows is cut in its holder.
   *
   * @param holder The object or list the text is a part of.
   * @param where The place, in words for a fault or a note: `objects[2].type`.
   */
  text(holder: unknown, key: string | number, where: string, length: number): Fault {
    const parts = holder as Record<string | number, unknown>;
    const value = parts[key];
    if (typeof value !== 'string') return `${where} is not a text`;
    if (value.trim() === '') return `${where} is empty`;
    if (value.length > length) {
      parts[key] = cutTo(value, length);
      this.cut.push(
        `${where} was cut: it had ${value.length} characters, and the part holds ${length}`,
      );
    }
    return undefined;
  }

  /** A list of texts: no more entries than the form takes, each a text that is there. */
  list(
    holder: unknown,
    key: string,
    where: string,
    limits: { readonly items: number; readonly length: number },
  ): Fault {
    const value = (holder as Record<string, unknown>)[key];
    const fault = entriesFault(value, where, limits.items);
    if (fault !== undefined) return fault;
    const entries = value as unknown[];
    for (const index of entries.keys()) {
      const found = this.text(entries, index, `${where}[${index}]`, limits.length);
      if (found !== undefined) return found;
    }
    return undefined;
  }
}

/**
 * A copy of an answer that a reading may change. An answer is parsed JSON; anything else is
 * returned as it is, and fails the form at its first part.
 */
export function copyOf(answer: unknown): unknown {
  try {
    return structuredClone(answer);
  } catch {
    return answer;
  }
}

/** What was cut, as one sentence for the record; nothing when nothing was. */
export function cutNote(cut: readonly string[]): string | undefined {
  if (cut.length === 0) return undefined;
  const shown = cut.slice(0, 5).join('; ');
  return `Texts of the answer were longer than the form allows and were cut: ${shown}${
    cut.length > 5 ? `; and ${cut.length - 5} more` : ''
  }.`;
}
