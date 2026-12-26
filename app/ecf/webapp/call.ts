/**
 * Calls to the backend: reads, and calls that change something.
 *
 * On BTP the application router stands before the backend and takes a change only with a token
 * it handed out to this session before (its protection against forged requests). A developer
 * machine has no router and asks for none. So a call is sent as it is; when the answer says
 * that a token is required, the token is fetched and the call is sent once more.
 */
import session from './session';

const TOKEN = 'X-CSRF-Token';
let token: string | undefined;

async function fetchToken(service: string): Promise<string | undefined> {
  try {
    const answer = await session.request(service, {
      method: 'HEAD',
      headers: { [TOKEN]: 'Fetch' },
    });
    return answer.headers.get(TOKEN) ?? undefined;
  } catch {
    return undefined;
  }
}

/** The message of an answer of the backend that refused something, or nothing. */
async function problemOf(answer: Response): Promise<string | undefined> {
  const body = (await answer.json().catch(() => null)) as {
    error?: { message?: string };
  } | null;
  return body?.error?.message;
}

/**
 * Posts to an action of a service of the backend.
 *
 * @param service The address of the service, for example `/odata/v4/run/`.
 * @param path The action below it.
 */
async function post(service: string, path: string, body: unknown = {}): Promise<Response> {
  const send = () =>
    session.request(`${service}${path}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json',
        ...(token === undefined ? {} : { [TOKEN]: token }),
      },
      body: JSON.stringify(body),
    });
  const answer = await send();
  if (answer.status !== 403 || (answer.headers.get(TOKEN) ?? '').toLowerCase() !== 'required') {
    return answer;
  }
  token = await fetchToken(service);
  return token === undefined ? answer : send();
}

/**
 * A call the backend did not answer as hoped: refused, with what the backend said, or failed.
 */
export class CallError extends Error {
  /** The status of the answer; 0 when there was no answer at all. */
  readonly status: number;
  /** What the backend said, where it said something. */
  readonly said: string | undefined;

  constructor(status: number, said?: string) {
    super(said ?? String(status));
    this.status = status;
    this.said = said;
  }
}

/**
 * Reads from the backend.
 *
 * @param address The whole address, for example `/odata/v4/run/me()`.
 * @returns What the backend answered.
 * @throws {CallError} When the backend refused, failed or did not answer.
 */
async function read<T>(address: string, headers: Record<string, string> = {}): Promise<T> {
  let answer: Response;
  try {
    answer = await session.request(address, {
      headers: { accept: 'application/json', ...headers },
    });
  } catch {
    throw new CallError(0);
  }
  if (!answer.ok) throw new CallError(answer.status, await problemOf(answer));
  try {
    return (await answer.json()) as T;
  } catch {
    throw new CallError(0);
  }
}

/**
 * Posts to an action, as `post` does, and returns what the action answered.
 *
 * @throws {CallError} When the backend refused, failed or did not answer.
 */
async function act<T = unknown>(service: string, path: string, body: unknown = {}): Promise<T> {
  let answer: Response;
  try {
    answer = await post(service, path, body);
  } catch {
    throw new CallError(0);
  }
  if (!answer.ok) throw new CallError(answer.status, await problemOf(answer));
  return (await answer.json().catch(() => null)) as T;
}

/**
 * What to tell a person about a call that did not work, the same on every page: that the thing
 * is not there, what the backend said when it refused, or that ECF did not answer. A failure of
 * the backend is not shown as "not found", and no number of a status is shown.
 *
 * @param text Gives the text of a key of the texts of the UI.
 * @param notThere The key of the text for something that is not there, where the page has one.
 */
function problemText(error: unknown, text: (key: string) => string, notThere?: string): string {
  const status = error instanceof CallError ? error.status : 0;
  const said = error instanceof CallError ? error.said : undefined;
  if (status === 401) return text('callSessionEnded');
  if (status === 404 && notThere !== undefined) return text(notThere);
  // What ECF said itself, also where it could not do the thing because another system did not
  // answer it. An error of the backend that nobody foresaw says nothing a person can use.
  if (status >= 400 && status !== 500 && said) return said;
  return text('callNoAnswer');
}

/**
 * What the backend tells the person beside its answer: notes of a call that worked, which it
 * sends in a header of the answer.
 */
function notesOf(answer: Response): string[] {
  try {
    const notes = JSON.parse(answer.headers.get('sap-messages') ?? '[]') as unknown;
    return Array.isArray(notes)
      ? notes
          .map((note) => (note as { message?: unknown } | null)?.message)
          .filter((text): text is string => typeof text === 'string' && text !== '')
      : [];
  } catch {
    return [];
  }
}

/** Whether a call failed because the backend did not answer or failed, not because it refused. */
const noAnswer = (error: unknown): boolean =>
  !(error instanceof CallError) || error.status === 0 || error.status >= 500;

export default { post, problemOf, read, act, problemText, notesOf, noAnswer };
