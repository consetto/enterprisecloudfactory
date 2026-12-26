/**
 * Small things the agent steps share: what may stand in a heading of a task, and how what ECF
 * kept of earlier work is read again.
 */

/**
 * Whether a name may stand in the heading of a section: a path or an identifier, without a
 * blank. A heading stands outside the fence, where the agent reads the words of the process, so
 * nothing that reads as a sentence gets there (AI-09). What fails this is named inside the
 * fence, with the material it belongs to.
 */
export function isPlainName(text: string): boolean {
  return /^[\w./@+#$~%=,-]{1,200}$/.test(text);
}

/** What ECF kept cannot be read any more. The message says what, for the reason of a step. */
export class KeptUnreadable extends Error {
  override readonly name = 'KeptUnreadable';
}

/**
 * Reads what ECF kept as JSON: a review, a draft, the record of a check.
 *
 * @param what What it is, in words for the reason of a step: "the review of the requirement".
 * @throws {KeptUnreadable} When the content is no JSON object. A step that needs it fails with
 *   this sentence, in place of an error of the parser that names no cause.
 */
export function parseKept<T>(content: string | null | undefined, what: string): T {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content ?? '');
  } catch {
    parsed = undefined;
  }
  if (typeof parsed !== 'object' || parsed === null) {
    throw new KeptUnreadable(
      `What ECF kept as ${what} cannot be read: it is not what ECF wrote. The step cannot go on from it; an operator has to look at the record.`,
    );
  }
  return parsed as T;
}

/**
 * A text cut to a length, with what was left out said at its end.
 *
 * @param more What follows the number of characters left out, such as "of the review".
 */
export function cutText(text: string, length: number, more = ''): string {
  if (text.length <= length) return text;
  return `${text.slice(0, length)}\n[cut: ${text.length - length} more characters${more === '' ? '' : ` ${more}`}]`;
}
