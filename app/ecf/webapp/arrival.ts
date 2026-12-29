import History from 'sap/ui/core/routing/History';
import nav from './nav';

/**
 * Whether a person opened a page or went back to it. The framework keeps every page and shows
 * it again where it was left. That is right for the way back; a page that is opened, from a
 * list, a link or the bell, begins at its top, where what matters now stands.
 */
/** How often it is looked for that the page is shown, and for how long. */
const LOOK_MS = 50;
const LOOKS = 60;

const shownNow = (): string => window.location.hash.replace(/^#?\/?/, '').split('?')[0] ?? '';

export default {
  /**
   * Calls `top` each time a person opens the page, once it is shown.
   *
   * @param here Whether the address is one of the page.
   * @param element What the page is in the document, where it is there.
   * @returns What stops it.
   */
  watch(here: () => boolean, element: () => Element | null, top: () => void): () => void {
    let last = shownNow();
    const onAddress = (): void => {
      const now = shownNow();
      // The state of a list or a page behind the question mark is no other page.
      if (now === last) return;
      last = now;
      if (!here()) return;
      const direction = History.getInstance().getDirection() as string;
      const returned = direction === 'Backwards' || direction === 'Forwards';
      if (returned && !nav.opens(now)) return;
      // The address changes before the page is shown, and what is hidden does not scroll.
      const look = (left: number): void => {
        if (shownNow() !== now) return;
        if ((element()?.getClientRects().length ?? 0) > 0) top();
        else if (left > 0) window.setTimeout(() => look(left - 1), LOOK_MS);
      };
      window.setTimeout(() => look(LOOKS), 0);
    };
    window.addEventListener('hashchange', onAddress);
    return () => window.removeEventListener('hashchange', onAddress);
  },
};
