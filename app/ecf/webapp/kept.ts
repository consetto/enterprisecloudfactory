/**
 * What a person set in the lists, the search, the filters and the tab, kept for this tab of the
 * browser, so that it is there again after the page was loaded again.
 *
 * Fiori elements keeps the state of a list only inside a launchpad of SAP, which ECF does not
 * have. The state is kept for the person who set it: whoever signs in after them in the same tab
 * starts with empty lists, and signing out deletes it.
 */
const KEPT = 'ecf.lists';

/** The state of a list as the framework describes it: by the name of the control it is of. */
export type ListState = Record<string, unknown>;

interface Kept {
  person: string;
  lists: Record<string, ListState>;
}

/**
 * The parts of the state that are kept: the filter bar with the search, the tabs, and what the
 * framework adds of its own, without which it does not finish applying the others.
 */
const PARTS = /FilterBar|TabMultipleMode|^#additionalStates$/;

function read(person: string): Kept {
  try {
    const kept = JSON.parse(window.sessionStorage.getItem(KEPT) ?? 'null') as Kept | null;
    if (kept && kept.person === person && kept.lists) return kept;
  } catch {
    // A browser that keeps nothing, or a text that is no state: as if nothing was kept.
  }
  return { person, lists: {} };
}

/** Keeps the state of a list. */
function keep(person: string, list: string, state: ListState): void {
  const kept = read(person);
  kept.lists[list] = Object.fromEntries(Object.entries(state).filter(([name]) => PARTS.test(name)));
  try {
    window.sessionStorage.setItem(KEPT, JSON.stringify(kept));
  } catch {
    // A browser that keeps nothing: the list is empty after the page was loaded again.
  }
}

/** The state of a list that was kept for this person. */
function of(person: string, list: string): ListState | undefined {
  return read(person).lists[list];
}

/** Deletes what was kept, for all lists. */
function forget(): void {
  try {
    window.sessionStorage.removeItem(KEPT);
  } catch {
    // A browser that keeps nothing has nothing to delete.
  }
}

export default { keep, of, forget };
