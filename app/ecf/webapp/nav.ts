import History from 'sap/ui/core/routing/History';

/**
 * Navigation inside the application. Fiori elements keeps its own account of the browser's
 * history and rewrites it, for example when a person returns to a page they visited before
 * (architecture, section 7.17). An address that is changed behind its back in that moment
 * leaves the next list without its data. So every step inside the application goes through the
 * navigation of the framework, from the pages and from the frame alike.
 *
 * On its own the framework keeps a page in the history only when it takes it for the parent of
 * the next one, by the names in the address: a list and a page of it are the same to it, and
 * pages of different kinds have nothing to do with each other. Each took the place of the one
 * before, and "Back" led from everywhere to the home page. The framework has a switch that keeps
 * the page before (`bPreserveHistory`); it is set for every step here, also for those the
 * framework takes itself, as from a row of a list to its page. A step to the page that is shown,
 * as when a filter of a list goes into the address, still takes the place of its entry.
 */
interface RouterProxy {
  navToHash(hash: string, preserveHistory?: boolean, ...more: unknown[]): Promise<boolean>;
  waitForNavigation?(): Promise<unknown>;
}

let proxy: RouterProxy | undefined;
/** The steps asked for, one after the other: each starts when the one before has finished. */
let steps: Promise<unknown> = Promise.resolve();
let lastAt = 0;
/** Without the marks before an address, and without the state of a list behind it. */
const bare = (text: string): string => text.replace(/^#?\/?/, '').split('?')[0] ?? '';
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
    const router = (component as { getRouterProxy?(): RouterProxy }).getRouterProxy?.();
    if (router) {
      const go = router.navToHash.bind(router);
      router.navToHash = (hash, _preserveHistory, ...more) => go(hash, true, ...more);
    }
    proxy = router;
  },
  /** Goes to an address of the application, written like `/Runs` or `/Runs(<id>)`. */
  to(hash: string): void {
    if (!proxy) {
      window.location.hash = hash;
      return;
    }
    step(async (router) => {
      await within(router.navToHash(hash), STEP_MS);
      // The address says whether the step was taken; if not, the browser takes it.
      if (bare(window.location.hash) !== bare(hash)) window.location.hash = hash;
    });
  },
  /**
   * Goes back to the page the person came from, as the browser does.
   *
   * @param above Where to go when there is none, because the page was opened by its address:
   *   from a link in Cloud ALM, for example.
   */
  back(above: string): void {
    if (History.getInstance().getPreviousHash() === undefined) this.to(above);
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
