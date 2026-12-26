/**
 * Whether the person is at the page. What the page reads again by itself (the bell, the numbers
 * of the home page, the page of a run) it reads only while they are: a page left open and
 * unattended must not keep the session alive for ever, which ends by inactivity only when
 * nothing is asked in its name.
 */
/** Without input for this long, the page counts as unattended. */
const IDLE_MS = 15 * 60_000;

let lastInput = Date.now();
const noted = (): void => {
  lastInput = Date.now();
};
for (const name of ['pointerdown', 'keydown', 'wheel', 'touchstart']) {
  window.addEventListener(name, noted, { capture: true, passive: true });
}

export default {
  /** Whether the page is shown and the person did something with it lately. */
  attended(now = Date.now()): boolean {
    return !document.hidden && now - lastInput < IDLE_MS;
  },
  IDLE_MS,
};
