/**
 * What the lists find when a person types several words: the rows that hold every one of them,
 * in any order and in any of the searched columns (requirements D80).
 *
 * CAP's own search on PostgreSQL looks for the first word only and ignores the rest, so that a
 * second word narrowed nothing. The search is one function of CAP's database service, which it
 * renders into SQL; ECF puts its own in that place, for every list alike.
 */
import cds from '@sap/cds';

/** More words than a person types narrow nothing further; they would only make the SQL longer. */
const MOST_WORDS = 20;

/** The words of a search. What stands in quotation marks is one, as it is written. */
export function wordsOf(text: string): string[] {
  const words = [...text.matchAll(/"((?:[^"\\]|\\.)*)"|(\S+)/g)].map(([, quoted, word]) =>
    quoted === undefined ? (word ?? '') : quoted.replace(/\\(.)/g, '$1').trim(),
  );
  return [...new Set(words.filter((word) => word !== ''))].slice(0, MOST_WORDS);
}

type Expression = object;
/** What CAP calls the functions of its SQL on: it renders an expression, its values as parameters. */
interface Renderer {
  expr(expression: Expression): string;
}
type SearchFunction = (
  this: Renderer,
  columns: Expression & { list?: readonly Expression[] },
  text: { val?: unknown },
) => string;

const search: SearchFunction = function (columns, text) {
  // Nothing to look for hides nothing: every text contains the empty one.
  const found = wordsOf(String(text.val ?? ''));
  const words = found.length === 0 ? [''] : found;
  const within = (column: Expression, word: string) =>
    this.expr({
      func: 'contains',
      args: [
        { func: 'tolower', args: [column] },
        { func: 'tolower', args: [{ val: word }] },
      ],
    });
  return `(${words
    .map((word) => `(${(columns.list ?? [columns]).map((one) => within(one, word)).join(' or ')})`)
    .join(' and ')})`;
};

/** Puts ECF's search in the place of CAP's. Fails when a new version of CAP has it elsewhere. */
export function searchEveryWord(): void {
  const { class: service } = cds.db as unknown as {
    class?: { CQN2SQL?: { Functions?: Record<string, unknown> } };
  };
  const functions = service?.CQN2SQL?.Functions;
  if (typeof functions?.search !== 'function') {
    throw new Error('CAP has no search function where ECF replaces it: see srv/search.ts.');
  }
  functions.search = search;
}
