/**
 * Text between ECF and the rich text of work items.
 *
 * Reading: Cloud ALM returns descriptions and documents as HTML. Agents get their plain text.
 * Writing: ECF never passes HTML on that someone else wrote. It builds its own from plain text,
 * escaping every character that could be markup (requirement CALM-10).
 */

const ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
};

/** Plain text as HTML text: nothing in it is read as markup. */
export function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, name: string) => {
    if (name.startsWith('#')) {
      const code =
        name[1]?.toLowerCase() === 'x'
          ? Number.parseInt(name.slice(2), 16)
          : Number.parseInt(name.slice(1), 10);
      return Number.isInteger(code) && code > 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : whole;
    }
    return ENTITIES[name.toLowerCase()] ?? whole;
  });
}

export interface PlainText {
  readonly text: string;
  /** Images the HTML refers to. Their content is not part of the text. */
  readonly images: number;
  /**
   * Characters at the end of the HTML that were not read, because it is longer than
   * `MAX_HTML_CHARACTERS`. Absent when all of it was read.
   */
  readonly unread?: number;
}

/**
 * How much HTML is read. A description or a document is cut to some ten thousand characters
 * of text afterwards; what comes behind two million characters of HTML would not be in it.
 */
export const MAX_HTML_CHARACTERS = 2_000_000;

/** Elements that stand on lines of their own. */
const BLOCKS = new Set([
  'p',
  'div',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'tr',
  'table',
  'ul',
  'ol',
  'blockquote',
  'pre',
]);
/** The start of a tag: whether it closes, and its name. */
const TAG = /<(\/?)(\w+)/y;
const CLOSES = { script: /<\/script\s*>/gi, style: /<\/style\s*>/gi };

/** What stands in the text for a tag, by its name and by what follows the name in it. */
function inPlaceOf(closing: boolean, name: string, rest: string): string {
  if (closing) {
    // A closing tag counts when nothing but space follows its name.
    if (rest.trim() !== '') return '';
    if (name === 'td' || name === 'th') return ' | ';
    return BLOCKS.has(name) ? '\n' : '';
  }
  if (name === 'li') return '\n- ';
  if (name === 'br') return /^\s*\/?$/.test(rest) ? '\n' : '';
  return BLOCKS.has(name) ? '\n' : '';
}

/**
 * HTML without its tags, comments, scripts and styles; what stands on a line of its own gets
 * one.
 *
 * Read once from the front, and nothing is looked for a second time: the text is written by
 * whoever may write a work item or a document, and a text with many tags, comments or scripts
 * that never end must not hold the backend up for longer than its length.
 */
function withoutTags(html: string): string {
  const parts: string[] = [];
  // Once a comment, a script or a style without an end was found, none behind it has one.
  const endless = { comment: false, script: false, style: false };
  let at = 0;
  while (at < html.length) {
    const open = html.indexOf('<', at);
    if (open === -1) break;
    parts.push(html.slice(at, open));
    at = open;
    if (!endless.comment && html.startsWith('<!--', open)) {
      const end = html.indexOf('-->', open + 4);
      if (end !== -1) {
        at = end + 3;
        continue;
      }
      endless.comment = true;
    }
    TAG.lastIndex = open;
    const tag = TAG.exec(html);
    const closing = tag?.[1] === '/';
    const name = (tag?.[2] ?? '').toLowerCase();
    if (!closing && (name === 'script' || name === 'style') && !endless[name]) {
      const closes = CLOSES[name];
      closes.lastIndex = TAG.lastIndex;
      if (closes.exec(html)) {
        at = closes.lastIndex;
        continue;
      }
      endless[name] = true;
    }
    const end = html.indexOf('>', open + 1);
    // No tag ends behind this point: the rest is text as it stands.
    if (end === -1) break;
    parts.push(inPlaceOf(closing, name, tag ? html.slice(TAG.lastIndex, end) : ''));
    at = end + 1;
  }
  parts.push(html.slice(at));
  return parts.join('');
}

/**
 * The plain text of HTML, for an agent to read: paragraphs and list items on lines of their own,
 * table cells separated, scripts and styles dropped. Not a renderer; nothing is executed or
 * fetched.
 */
export function textOfHtml(html: string): PlainText {
  const unread = Math.max(0, html.length - MAX_HTML_CHARACTERS);
  const read = unread > 0 ? html.slice(0, MAX_HTML_CHARACTERS) : html;
  const images = (read.match(/<img\b/gi) ?? []).length;
  const text = decodeEntities(withoutTags(read))
    .replace(/[ \t\u00a0]+/g, ' ')
    .replace(/ ?\n ?/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return { text, images, ...(unread > 0 ? { unread } : {}) };
}

/** Text cut to a length, with a note of how much is missing. */
export function cutText(text: string, limit: number): { text: string; cut: number } {
  if (text.length <= limit) return { text, cut: 0 };
  return { text: text.slice(0, limit), cut: text.length - limit };
}
