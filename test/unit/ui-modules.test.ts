/**
 * The parts of the UI that are plain functions: how it calls the backend, what it tells a person
 * when a call did not work, who is signed in, and what it knows of a file by its name.
 *
 * They run here without a browser, with stand-ins for what a page has. The modules are loaded by
 * their path, anew for every test: they keep a token, a person and a time, and are written for
 * the build of the UI, not for the compiler of the backend.
 */
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const WEBAPP = join(import.meta.dirname, '..', '..', 'app', 'ecf', 'webapp');
const load = async <T>(name: string): Promise<T> =>
  (await import(pathToFileURL(join(WEBAPP, name)).href)) as T;

interface CallError extends Error {
  status: number;
  said: string | undefined;
}
interface Call {
  default: {
    post(service: string, path: string, body?: unknown): Promise<Response>;
    read<T>(address: string, headers?: Record<string, string>): Promise<T>;
    act<T>(service: string, path: string, body?: unknown): Promise<T>;
    problemText(error: unknown, text: (key: string) => string, notThere?: string): string;
    notesOf(answer: Response): string[];
    noAnswer(error: unknown): boolean;
  };
  CallError: new (status: number, said?: string) => CallError;
}
interface Session {
  default: {
    request(address: string, init?: RequestInit): Promise<Response>;
    signOut(endpoint: string, service: string): Promise<false | undefined>;
  };
}
type Asked = { person: { id?: string; roles?: string[] } } | { problem: string };
interface Person {
  default: { read(): Promise<Asked>; roles(): Promise<string[]> };
}

/** What the page sent, as the backend sees it. */
interface Sent {
  address: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
}
const sent: Sent[] = [];
/** The page of the browser, as far as the modules use it. */
const page = {
  kept: new Map<string, string>(),
  keeps: true,
  reloads: 0,
  wentTo: [] as string[],
  hidden: false,
  listeners: new Map<string, () => void>(),
};

/** Puts a backend in place that answers every call with what the test says. */
function backend(answer: (call: Sent) => Response | Promise<Response>): void {
  vi.stubGlobal('fetch', async (address: string, init: RequestInit = {}) => {
    const call: Sent = {
      address,
      method: init.method ?? 'GET',
      headers: Object.fromEntries(
        Object.entries((init.headers ?? {}) as Record<string, string>).map(([name, value]) => [
          name.toLowerCase(),
          value,
        ]),
      ),
      body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined,
    };
    sent.push(call);
    return answer(call);
  });
}
const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
const refusal = (status: number, message: string) => json(status, { error: { message } });

beforeEach(() => {
  vi.resetModules();
  sent.length = 0;
  page.kept.clear();
  page.keeps = true;
  page.reloads = 0;
  page.wentTo.length = 0;
  page.hidden = false;
  page.listeners.clear();
  const storage = {
    getItem(name: string) {
      if (!page.keeps) throw new Error('The browser keeps nothing.');
      return page.kept.get(name) ?? null;
    },
    setItem(name: string, value: string) {
      if (!page.keeps) throw new Error('The browser keeps nothing.');
      page.kept.set(name, value);
    },
    removeItem(name: string) {
      if (!page.keeps) throw new Error('The browser keeps nothing.');
      page.kept.delete(name);
    },
  };
  vi.stubGlobal('window', {
    sessionStorage: storage,
    location: {
      reload: () => {
        page.reloads += 1;
      },
      replace: (address: string) => void page.wentTo.push(address),
    },
    addEventListener: (name: string, listener: () => void) => page.listeners.set(name, listener),
  });
  vi.stubGlobal('document', {
    get hidden() {
      return page.hidden;
    },
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('what a person set in the lists', () => {
  interface KeptLists {
    default: {
      keep(person: string, list: string, state: Record<string, unknown>): void;
      of(person: string, list: string): Record<string, unknown> | undefined;
      forget(): void;
    };
  }
  const FILTER = { 'fe::FilterBar::Runs::FilterBar': { innerState: { filter: 'net' } } };
  const TAB = { 'fe::TabMultipleMode::Control': { selectedKey: 'all' }, '#additionalStates': {} };

  it('is kept for each list: the search, the filters and the tab, and nothing else', async () => {
    const { default: kept } = await load<KeptLists>('kept.ts');
    kept.keep('anna', 'Runs', { ...FILTER, 'fe::table::Table': { columns: [] } });
    kept.keep('anna', 'Features', TAB);
    expect(kept.of('anna', 'Runs')).toEqual(FILTER);
    expect(kept.of('anna', 'Features')).toEqual(TAB);
    expect(kept.of('anna', 'Requirements')).toBeUndefined();
    kept.forget();
    expect(kept.of('anna', 'Runs')).toBeUndefined();
  });

  it('is not shown to another person who signs in in the same tab, and is gone then', async () => {
    const { default: kept } = await load<KeptLists>('kept.ts');
    kept.keep('anna', 'Runs', FILTER);
    expect(kept.of('ben', 'Runs')).toBeUndefined();
    kept.keep('ben', 'Features', TAB);
    expect(page.kept.get('ecf.lists')).not.toContain('net');
    expect(kept.of('anna', 'Runs')).toBeUndefined();
  });

  it('is nothing in a browser that keeps nothing, and when what is kept cannot be read', async () => {
    const { default: kept } = await load<KeptLists>('kept.ts');
    for (const text of ['no JSON', '7', '{"person":"anna"}']) {
      page.kept.set('ecf.lists', text);
      expect(kept.of('anna', 'Runs'), text).toBeUndefined();
    }
    page.keeps = false;
    expect(() => kept.keep('anna', 'Runs', FILTER)).not.toThrow();
    expect(kept.of('anna', 'Runs')).toBeUndefined();
    expect(() => kept.forget()).not.toThrow();
  });
});

describe('a call of the UI that changes something', () => {
  const SERVICE = '/odata/v4/run/';

  it('is sent as a script sends it, with what it carries as JSON', async () => {
    backend(() => json(200, { value: 'done' }));
    const { default: call } = await load<Call>('call.ts');
    const answer = await call.post(SERVICE, 'Runs(1)/retry', { reason: 'again' });
    expect(answer.status).toBe(200);
    expect(sent).toEqual([
      {
        address: '/odata/v4/run/Runs(1)/retry',
        method: 'POST',
        headers: {
          'x-requested-with': 'XMLHttpRequest',
          'content-type': 'application/json',
          accept: 'application/json',
        },
        body: { reason: 'again' },
      },
    ]);
  });

  it('fetches the token the router asks for, sends the call once more, and keeps the token', async () => {
    backend((call) => {
      if (call.method === 'HEAD') {
        return new Response(null, { status: 200, headers: { 'X-CSRF-Token': 'token-1' } });
      }
      return call.headers['x-csrf-token'] === 'token-1'
        ? json(200, { value: 'done' })
        : new Response('Forbidden', { status: 403, headers: { 'X-CSRF-Token': 'Required' } });
    });
    const { default: call } = await load<Call>('call.ts');
    expect(await call.act(SERVICE, 'Runs(1)/retry')).toEqual({ value: 'done' });
    expect(sent.map((each) => [each.method, each.address, each.headers['x-csrf-token']])).toEqual([
      ['POST', '/odata/v4/run/Runs(1)/retry', undefined],
      ['HEAD', '/odata/v4/run/', 'Fetch'],
      ['POST', '/odata/v4/run/Runs(1)/retry', 'token-1'],
    ]);
    // The next call carries the token at once.
    sent.length = 0;
    await call.act(SERVICE, 'Runs(1)/pause');
    expect(sent.map((each) => [each.method, each.headers['x-csrf-token']])).toEqual([
      ['POST', 'token-1'],
    ]);
  });

  it('is not sent again when it was refused for something else, or when no token is handed out', async () => {
    backend(() => refusal(403, 'Starting this stage needs the role Developer.'));
    const { default: call, CallError } = await load<Call>('call.ts');
    const refused = await call.act(SERVICE, 'Runs(1)/start').catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(CallError);
    expect(refused).toMatchObject({
      status: 403,
      said: 'Starting this stage needs the role Developer.',
    });
    expect(sent).toHaveLength(1);

    // A router that asks for a token and hands out none: the refusal is the answer.
    sent.length = 0;
    backend((each) =>
      each.method === 'HEAD'
        ? new Response(null, { status: 200 })
        : new Response('Forbidden', { status: 403, headers: { 'x-csrf-token': 'required' } }),
    );
    expect(await call.act(SERVICE, 'Runs(1)/start').catch((error: unknown) => error)).toMatchObject(
      { status: 403, said: undefined },
    );
    expect(sent.map((each) => each.method)).toEqual(['POST', 'HEAD']);
  });

  it('answers nothing for an action that returns nothing', async () => {
    backend(() => new Response(null, { status: 204 }));
    const { default: call } = await load<Call>('call.ts');
    expect(await call.act(SERVICE, 'notificationsSeen')).toBeNull();
  });
});

describe('a call of the UI that reads', () => {
  it('returns what the backend answered, and sends the headers it was given', async () => {
    backend(() => json(200, { id: 'ada' }));
    const { default: call } = await load<Call>('call.ts');
    expect(await call.read('/odata/v4/run/me()', { 'ECF-Project': 'p1' })).toEqual({ id: 'ada' });
    expect(sent[0]?.headers).toEqual({
      'x-requested-with': 'XMLHttpRequest',
      accept: 'application/json',
      'ecf-project': 'p1',
    });
  });

  it('fails with the status and with what the backend said, and with no status when nothing answered', async () => {
    const { default: call } = await load<Call>('call.ts');
    backend(() => refusal(404, 'ECF has read no such requirement.'));
    expect(await call.read('/x').catch((error: unknown) => error)).toMatchObject({
      status: 404,
      said: 'ECF has read no such requirement.',
    });
    // An answer that is not what the backend writes: the status, and nothing said.
    backend(() => new Response('<html>Bad Gateway</html>', { status: 502 }));
    expect(await call.read('/x').catch((error: unknown) => error)).toMatchObject({
      status: 502,
      said: undefined,
    });
    backend(() => {
      throw new TypeError('Failed to fetch');
    });
    expect(await call.read('/x').catch((error: unknown) => error)).toMatchObject({ status: 0 });
    // The page of a proxy where the answer of the backend should be.
    backend(() => new Response('<html>Sign in</html>', { status: 200 }));
    expect(await call.read('/x').catch((error: unknown) => error)).toMatchObject({ status: 0 });
  });
});

describe('what the UI tells a person about a call that did not work', () => {
  const text = (key: string) => `[${key}]`;

  it('is that the session ended, that the thing is not there, what ECF said, or that ECF did not answer', async () => {
    const { default: call, CallError } = await load<Call>('call.ts');
    const told = (status: number, said?: string, notThere?: string) =>
      call.problemText(new CallError(status, said), text, notThere);
    expect(told(401, 'Unauthorized')).toBe('[callSessionEnded]');
    expect(told(404, 'Not Found', 'reqNotThere')).toBe('[reqNotThere]');
    // A page without a text of its own for it says what the backend said.
    expect(told(404, 'ECF has read no such requirement.')).toBe(
      'ECF has read no such requirement.',
    );
    expect(told(409, 'The run is paused. Resume it first.')).toBe(
      'The run is paused. Resume it first.',
    );
    // Also where ECF could not do it because another system did not answer.
    expect(told(502, 'DEV could not be asked for the transport request.')).toBe(
      'DEV could not be asked for the transport request.',
    );
    // An error nobody foresaw says nothing a person can use, and no status is shown as a number.
    expect(told(500, "Cannot read properties of undefined (reading 'ID')")).toBe('[callNoAnswer]');
    expect(told(403)).toBe('[callNoAnswer]');
    expect(told(0)).toBe('[callNoAnswer]');
    expect(call.problemText(new TypeError('Failed to fetch'), text, 'reqNotThere')).toBe(
      '[callNoAnswer]',
    );
  });

  it('tells a refusal from a backend that did not answer or failed', async () => {
    const { default: call, CallError } = await load<Call>('call.ts');
    expect(call.noAnswer(new CallError(0))).toBe(true);
    expect(call.noAnswer(new CallError(500, 'x'))).toBe(true);
    expect(call.noAnswer(new CallError(503))).toBe(true);
    expect(call.noAnswer(new Error('anything else'))).toBe(true);
    expect(call.noAnswer(new CallError(400, 'x'))).toBe(false);
    expect(call.noAnswer(new CallError(404))).toBe(false);
  });

  it('reads the notes the backend sends beside an answer, and takes a header it cannot read for none', async () => {
    const { default: call } = await load<Call>('call.ts');
    const withNotes = (notes: string) =>
      call.notesOf(new Response(null, { status: 204, headers: { 'sap-messages': notes } }));
    expect(
      withNotes(
        JSON.stringify([
          { code: 'x', message: 'The team could not be read.' },
          { message: '' },
          { message: 7 },
          null,
          { message: 'Read again later.' },
        ]),
      ),
    ).toEqual(['The team could not be read.', 'Read again later.']);
    expect(withNotes('not JSON')).toEqual([]);
    expect(withNotes('{"message":"no list"}')).toEqual([]);
    expect(call.notesOf(new Response(null, { status: 204 }))).toEqual([]);
  });
});

describe('the session of a person with ECF', () => {
  it('loads the page again when it has ended, and not again and again', async () => {
    vi.useFakeTimers({ now: new Date('2026-12-21T10:00:00Z') });
    backend(() => new Response('Unauthorized', { status: 401 }));
    const { default: session } = await load<Session>('session.ts');
    // The caller gets the answer as any answer that is not good.
    expect((await session.request('/odata/v4/run/me()')).status).toBe(401);
    expect(page.reloads).toBe(1);
    // A sign-in that did not help: no second load within half a minute.
    vi.setSystemTime(new Date('2026-12-21T10:00:29Z'));
    await session.request('/odata/v4/run/me()');
    expect(page.reloads).toBe(1);
    vi.setSystemTime(new Date('2026-12-21T10:00:31Z'));
    await session.request('/odata/v4/run/me()');
    expect(page.reloads).toBe(2);
  });

  it('loads the page again in a browser that keeps nothing, and leaves it for any other answer', async () => {
    page.keeps = false;
    backend(() => new Response('Unauthorized', { status: 401 }));
    const { default: session } = await load<Session>('session.ts');
    await session.request('/x');
    expect(page.reloads).toBe(1);
    for (const status of [200, 403, 404, 500]) {
      backend(() => new Response(null, { status }));
      await session.request('/x');
    }
    expect(page.reloads).toBe(1);
  });

  it('is ended at the router with the token of the session, and the browser goes where the router says', async () => {
    backend((call) =>
      call.method === 'HEAD'
        ? new Response(null, { status: 200, headers: { 'X-CSRF-Token': 'token-1' } })
        : new Response(' https://ids.example.com/logout?x=1\n', { status: 200 }),
    );
    const { default: session } = await load<Session>('session.ts');
    page.kept.set('ecf.lists', 'what the person searched for');
    expect(await session.signOut('/my/logout', '/odata/v4/run/')).toBeUndefined();
    expect(page.kept.has('ecf.lists')).toBe(false);
    expect(sent.map((each) => [each.method, each.address, each.headers['x-csrf-token']])).toEqual([
      ['HEAD', '/odata/v4/run/', 'Fetch'],
      ['POST', '/my/logout', 'token-1'],
    ]);
    expect(page.wentTo).toEqual(['https://ids.example.com/logout?x=1']);
  });

  it('is not left for anything but an address the router names, and says when it could not be ended', async () => {
    const { default: session } = await load<Session>('session.ts');
    for (const next of [
      'javascript:alert(1)',
      'http://ids.example.com/logout',
      '/logout',
      'https://ids.example.com/a b',
      '<html>https://ids.example.com</html>',
      '',
    ]) {
      backend(() => new Response(next, { status: 200 }));
      expect(await session.signOut('/my/logout', '/odata/v4/run/'), next).toBe(false);
    }
    backend((call) =>
      call.method === 'HEAD'
        ? new Response(null, { status: 200 })
        : new Response('https://ids.example.com/logout', { status: 403 }),
    );
    expect(await session.signOut('/my/logout', '/odata/v4/run/')).toBe(false);
    backend(() => {
      throw new TypeError('Failed to fetch');
    });
    expect(await session.signOut('/my/logout', '/odata/v4/run/')).toBe(false);
    expect(page.wentTo).toEqual([]);
  });
});

describe('who is signed in, as the UI knows it', () => {
  it('is asked of the backend once, for the frame and for every page', async () => {
    backend(() => json(200, { id: 'ada', roles: ['Developer', 'Reviewer'] }));
    const { default: person } = await load<Person>('person.ts');
    const [first, second] = await Promise.all([person.read(), person.read()]);
    expect(first).toEqual({ person: { id: 'ada', roles: ['Developer', 'Reviewer'] } });
    expect(second).toBe(first);
    expect(await person.roles()).toEqual(['Developer', 'Reviewer']);
    expect(sent.map((each) => each.address)).toEqual(['/odata/v4/run/me()']);
  });

  it('is asked again after the backend did not answer, and is nobody with a role until then', async () => {
    let answers = false;
    backend(() => (answers ? json(200, { id: 'ada' }) : new Response(null, { status: 503 })));
    const { default: person } = await load<Person>('person.ts');
    expect(await person.read()).toEqual({ problem: 'no-answer' });
    expect(await person.roles()).toEqual([]);
    answers = true;
    expect(await person.read()).toEqual({ person: { id: 'ada' } });
    // A person the backend names without roles has none.
    expect(await person.roles()).toEqual([]);
    expect(sent).toHaveLength(3);
  });

  it('is someone without a role of ECF when the backend refuses to say', async () => {
    backend(() => refusal(403, 'Forbidden'));
    const { default: person } = await load<Person>('person.ts');
    expect(await person.read()).toEqual({ problem: 'no-role' });
  });
});

describe('the project the frame of the page chose', () => {
  it('goes with every request as a header, and is taken away for all projects', async () => {
    const { default: scope } = await load<{
      default: {
        project(): string;
        setProject(id: string | null | undefined): void;
        headers(): Record<string, string | undefined>;
        fetchHeaders(): Record<string, string>;
      };
    }>('scope.ts');
    expect(scope.project()).toBe('');
    expect(scope.headers()).toEqual({ 'ECF-Project': undefined });
    expect(scope.fetchHeaders()).toEqual({ accept: 'application/json' });
    scope.setProject('p1');
    expect(scope.project()).toBe('p1');
    expect(scope.headers()).toEqual({ 'ECF-Project': 'p1' });
    expect(scope.fetchHeaders()).toEqual({ accept: 'application/json', 'ECF-Project': 'p1' });
    for (const none of [null, undefined, '']) {
      scope.setProject(none);
      expect(scope.fetchHeaders()).toEqual({ accept: 'application/json' });
    }
  });
});

describe('whether the person is at the page', () => {
  it('is so while the page is shown and they did something with it in the last quarter of an hour', async () => {
    vi.useFakeTimers({ now: new Date('2026-12-21T10:00:00Z') });
    const { default: idle } = await load<{
      default: { attended(now?: number): boolean; IDLE_MS: number };
    }>('idle.ts');
    expect(idle.IDLE_MS).toBe(15 * 60_000);
    expect([...page.listeners.keys()].sort()).toEqual([
      'keydown',
      'pointerdown',
      'touchstart',
      'wheel',
    ]);
    expect(idle.attended()).toBe(true);
    vi.setSystemTime(new Date('2026-12-21T10:14:59Z'));
    expect(idle.attended()).toBe(true);
    vi.setSystemTime(new Date('2026-12-21T10:15:00Z'));
    expect(idle.attended()).toBe(false);
    // Anything the person does counts, and the time starts anew.
    page.listeners.get('wheel')?.();
    expect(idle.attended()).toBe(true);
    // A page that is not shown is not attended, whatever was done with it.
    page.hidden = true;
    expect(idle.attended()).toBe(false);
  });
});

describe('what the UI knows of a file by its name', () => {
  it('is the language the editor shows it in', async () => {
    const { languageOf } = await load<{ languageOf(path: string): string }>('ext/languages.ts');
    expect(
      Object.fromEntries(
        [
          'src/zcl_order.clas.abap',
          'src/ZCL_ORDER.CLAS.ABAP',
          'src/zi_order.ddls.asddls',
          'src/zi_order.dcls.asdcls',
          'src/zi_order.bdef.asbdef',
          'src/zorder.tabl.acds',
          'src/zcl_order.clas.xml',
          '.abapgit.xml',
          '.ecf/manifest.yaml',
          '.github/workflows/check.yml',
          'docs/design/11-1.md',
          'docs/NOTES.markdown',
          'src/zorder.tabl.json',
          'LICENSE',
          'notes.abap.txt',
        ].map((path) => [path, languageOf(path)]),
      ),
    ).toEqual({
      'src/zcl_order.clas.abap': 'abap',
      'src/ZCL_ORDER.CLAS.ABAP': 'abap',
      'src/zi_order.ddls.asddls': 'cds',
      'src/zi_order.dcls.asdcls': 'cds',
      'src/zi_order.bdef.asbdef': 'cds',
      'src/zorder.tabl.acds': 'cds',
      'src/zcl_order.clas.xml': 'xml',
      '.abapgit.xml': 'xml',
      '.ecf/manifest.yaml': 'yaml',
      '.github/workflows/check.yml': 'yaml',
      'docs/design/11-1.md': 'markdown',
      'docs/NOTES.markdown': 'markdown',
      'src/zorder.tabl.json': 'plaintext',
      LICENSE: 'plaintext',
      'notes.abap.txt': 'plaintext',
    });
  });

  it('is whether it is shown as Markdown', async () => {
    // The module that loads the editor is one of UI5: it is defined, and not carried out here.
    vi.stubGlobal('sap', { ui: { define: () => undefined } });
    const { isMarkdown } = await load<{ isMarkdown(path: string): boolean }>('ext/markdown.ts');
    expect(isMarkdown('docs/design/11-1.md')).toBe(true);
    expect(isMarkdown('README.MD')).toBe(true);
    expect(isMarkdown('docs/notes.markdown')).toBe(true);
    expect(isMarkdown('docs/md')).toBe(false);
    expect(isMarkdown('docs/design.md.txt')).toBe(false);
    expect(isMarkdown('src/zcl_md.clas.abap')).toBe(false);
  });
});
