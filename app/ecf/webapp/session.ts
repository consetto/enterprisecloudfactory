/**
 * The session of the person with ECF.
 *
 * On BTP the application router signs people in and keeps their session. When the session has
 * ended, the router answers a page with a redirect to the sign-in, and a call of a script, one
 * that says it is one, with 401. So every call of the UI says that it comes from a script, and
 * a 401 loads the page again: that leads through the sign-in and back to the page the person
 * was on. A developer machine has no router; there the backend asks the browser itself.
 */
import kept from './kept';

const SCRIPT = { 'X-Requested-With': 'XMLHttpRequest' };
const TOKEN = 'X-CSRF-Token';
/** When the page was last loaded again for a sign-in, kept for this tab. */
const LOADED_AGAIN = 'ecf.signIn';
/** Not again within this time: a sign-in that does not help must not load the page forever. */
const NOT_AGAIN_MS = 30_000;

/** Loads the page again, which leads through the sign-in. */
function signIn(): void {
  try {
    const last = Number(window.sessionStorage.getItem(LOADED_AGAIN) ?? '0');
    if (Date.now() - last < NOT_AGAIN_MS) return;
    window.sessionStorage.setItem(LOADED_AGAIN, String(Date.now()));
  } catch {
    // A browser that keeps nothing: the page is loaded again without the brake.
  }
  window.location.reload();
}

/**
 * Calls the backend as `fetch` does, as a script, and signs in again when the session has ended.
 *
 * @returns The answer, also the 401: the caller treats it as any answer that is not good.
 */
async function request(address: string, init: RequestInit = {}): Promise<Response> {
  const answer = await fetch(address, {
    ...init,
    headers: { ...SCRIPT, ...(init.headers as Record<string, string> | undefined) },
  });
  if (answer.status === 401) signIn();
  return answer;
}

/**
 * Ends the session at the router and at the identity service, and leaves ECF.
 *
 * The router ends a session only for a request that carries the token of that session, so that
 * no other site can sign a person out; it answers with the address of the identity service to
 * go to, which ends its own session and shows the page that says so.
 *
 * @param endpoint The address of the router that ends the session.
 * @param service A service of the backend, where the router hands out the token.
 * @returns Nothing when the browser leaves; `false` when the session could not be ended.
 */
async function signOut(endpoint: string, service: string): Promise<false | undefined> {
  try {
    const asked = await request(service, { method: 'HEAD', headers: { [TOKEN]: 'Fetch' } });
    const token = asked.headers.get(TOKEN);
    const answer = await request(endpoint, {
      method: 'POST',
      headers: token ? { [TOKEN]: token } : {},
    });
    if (!answer.ok) return false;
    const next = (await answer.text()).trim();
    // The router names where to go; anything else than an address is not followed.
    if (!/^https:\/\/[^\s"'<>]+$/.test(next)) return false;
    kept.forget();
    window.location.replace(next);
    return undefined;
  } catch {
    return false;
  }
}

export default { request, signIn, signOut, SCRIPT };
