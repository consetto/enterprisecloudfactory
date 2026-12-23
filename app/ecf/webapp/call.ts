/**
 * Calls to the backend that change something.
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

export default { post, problemOf };
