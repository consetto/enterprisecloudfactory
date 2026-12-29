/**
 * Navigation inside the application. Fiori elements keeps its own account of the browser's
 * history and rewrites it, for example when a person returns to a page they visited before
 * (architecture, section 7.17). An address that is changed behind its back in that moment
 * leaves the next list without its data. So every step inside the application goes through the
 * navigation of the framework, from the pages and from the frame alike.
 */
interface RouterProxy {
  navToHash(hash: string): Promise<boolean>;
  navBack(): Promise<void>;
  waitForNavigation?(): Promise<unknown>;
}

let proxy: RouterProxy | undefined;
/** The steps asked for, one after the other: each starts when the one before has finished. */
let steps: Promise<unknown> = Promise.resolve();
let lastAt = 0;
/** The address a person opens now, without what follows a question mark. */
let opening: string | undefined;
/** Without the marks before an address, and without the state of a list behind it. */
const bare = (text: string): string => text.replace(/^#?\/?/, '').split('?')[0] ?? '';
// Left again, by whatever way: a way back to it later opens nothing.
window.addEventListener('hashchange', () => {
  if (bare(window.location.hash) !== opening) opening = undefined;
});
/**
 * The least time between two steps. A page of ECF's own that is shown again needs a moment
 * before the framework counts it as shown; a step away from it within that moment leaves the
 * list it leads to without its data (seen with SAPUI5 1.148; a wait of 300 ms was enough). A
 * person does not notice the wait: it only holds back a step that follows another at once.
 */
const SETTLE_MS = 500;
/**
 * How long a step of the framework may take. Called while the application starts, its
 * navigation can wait for an event that does not come, and the step would never be taken; then
 * the browser takes it.
 */
const STEP_MS = 1500;

/** What a promise gives, or nothing when it takes too long. */
const within = (promise: Promise<unknown> | undefined, ms: number): Promise<unknown> =>
  Promise.race([
    Promise.resolve(promise).catch(() => undefined),
    new Promise((resolve) => {
      window.setTimeout(resolve, ms);
    }),
  ]);

const step = (go: (proxy: RouterProxy) => Promise<unknown>): void => {
  const router = proxy;
  if (!router) return;
  steps = steps
    .then(() => within(router.waitForNavigation?.(), STEP_MS))
    .then(
      () =>
        new Promise((resolve) => {
          window.setTimeout(resolve, Math.max(0, lastAt + SETTLE_MS - Date.now()));
        }),
    )
    .then(() => go(router))
    .catch(() => undefined)
    .then(() => {
      lastAt = Date.now();
    });
};

export default {
  /** Called by the component once it is there. */
  use(component: unknown): void {
    proxy = (component as { getRouterProxy?(): RouterProxy }).getRouterProxy?.();
  },
  /** Goes to an address of the application, written like `/Runs` or `/Runs(<id>)`. */
  to(hash: string): void {
    if (!proxy) {
      window.location.hash = hash;
      return;
    }
    step(async (router) => {
      opening = bare(hash);
      await within(router.navToHash(hash), STEP_MS);
      // The address says whether the step was taken; if not, the browser takes it.
      if (bare(window.location.hash) !== bare(hash)) window.location.hash = hash;
    });
  },
  /**
   * Whether a person opens this address with a step inside the application. The framework goes
   * back in the history of the browser when the address is in it, so that the direction there
   * says nothing about a person who followed a link.
   */
  opens(address: string): boolean {
    return opening === bare(address);
  },
  back(): void {
    opening = undefined;
    if (proxy) step((router) => within(router.navBack(), STEP_MS));
    else window.history.back();
  },
  /**
   * For a link that also has its address: goes there inside the application, unless the person
   * asked for a new tab or window, which the browser does with the address.
   */
  follow(
    event: { getParameter(name: string): unknown; preventDefault(): void },
    hash: string,
  ): void {
    if (event.getParameter('ctrlKey') || event.getParameter('metaKey')) return;
    event.preventDefault();
    this.to(hash);
  },
};
