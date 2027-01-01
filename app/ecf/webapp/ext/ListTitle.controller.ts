import type ResourceBundle from 'sap/base/i18n/ResourceBundle';
import Log from 'sap/base/Log';
import type ExtensionAPI from 'sap/fe/templates/ListReport/ExtensionAPI';
import type Title from 'sap/m/Title';
import type Control from 'sap/ui/core/Control';
import ControllerExtension from 'sap/ui/core/mvc/ControllerExtension';
import type ResourceModel from 'sap/ui/model/resource/ResourceModel';
import kept, { type ListState } from '../kept';
import person from '../person';

/**
 * The text of the heading of each list and its address, by the name of its page in the manifest.
 */
const LISTS: Record<string, { heading: string; address: string }> = {
  Work: { heading: 'navWork', address: 'Work' },
  RunsList: { heading: 'navRuns', address: 'Runs' },
  RequirementsList: { heading: 'navRequirements', address: 'Requirements' },
  FeaturesList: { heading: 'navFeatures', address: 'Features' },
  PullRequests: { heading: 'navPullRequests', address: 'PullRequests' },
};

/** What the browser shows now, without the state of a list: `Runs`, or `Runs(<id>)`. */
const shownNow = (): string => window.location.hash.replace(/^#?\/?/, '').split('?')[0] ?? '';

/** What stops listening to the address again, by the id of the view. */
const listening = new Map<string, () => void>();

/** The lists that got back what was kept, by the id of the view: once, when they are made. */
const restored = new Set<string>();

/** What the framework has for the state of a page; the types of UI5 do not name it. */
interface ViewState {
  retrieveViewState(): Promise<ListState | undefined>;
  applyViewState(state: ListState, how: { navigationType: string }): Promise<void>;
}

/** Who is signed in; an empty text when the backend does not say. */
async function signedIn(): Promise<string> {
  const asked = await person.read();
  return 'person' in asked ? (asked.person.id ?? '') : '';
}

/** Keeps what a person set in a list. */
async function keep(list: string, viewState: ViewState): Promise<void> {
  const [id, state] = [await signedIn(), await viewState.retrieveViewState()];
  if (id !== '' && state) kept.keep(id, list, state);
}

/** Gives a list back what was kept for the person. What the framework cannot use is left out. */
async function restore(
  list: string,
  viewState: ViewState,
  extensionAPI: ExtensionAPI,
): Promise<void> {
  const state = kept.of(await signedIn(), list);
  if (!state) return;
  try {
    await viewState.applyViewState(state, { navigationType: 'iAppState' });
    // The framework counts the tabs when it opens the first one, not when it opens another.
    extensionAPI.refreshTabsCount();
  } catch (error) {
    // A filter a newer version of ECF does not have: the list begins as it does without it.
    Log.error(`The list ${list} did not get back what was kept of it`, error as Error);
  }
}

/**
 * Gives every list its own heading. Fiori elements shows the name of the application above a
 * list that has no saved views, the same on every list, and has no setting for another text;
 * the frame of ECF shows that name already.
 *
 * And reads a list again when a person returns to it. The framework keeps the page of a list
 * and shows what it read the first time: a run that was started since would be missing.
 *
 * And keeps the search, the filters and the tab of a list, so that they are there again after the
 * page was loaded again (`kept.ts`).
 *
 * @namespace ecf.ui.ext
 */
export default class ListTitle extends ControllerExtension {
  static overrides = {
    onInit(this: ListTitle) {
      const view = this.getView();
      const list = LISTS[view.getId().split('::').pop() ?? ''];
      if (!list) return;
      // The types of UI5 do not name `base`, the controller this extension belongs to.
      const { base } = this as unknown as {
        base: {
          getAppComponent(): { getModel(name: string): unknown };
          getExtensionAPI(): ExtensionAPI;
          viewState: ViewState;
        };
      };
      let away = shownNow() !== list.address;
      const onAddress = () => {
        const returned = away && shownNow() === list.address;
        away = shownNow() !== list.address;
        if (returned) void base.getExtensionAPI().refresh();
      };
      window.addEventListener('hashchange', onAddress);
      listening.set(view.getId(), () => window.removeEventListener('hashchange', onAddress));

      const onSet = () => void keep(list.address, base.viewState);
      const bars = view.findAggregatedObjects(true, (each) => each.isA('sap.ui.mdc.FilterBar'));
      for (const bar of bars) (bar as Control).attachEvent('search', onSet);
      (view.byId('fe::TabMultipleMode') as Control | undefined)?.attachEvent('select', onSet);

      const title = view.byId('fe::DynamicPageTitle') as
        | (Control & { getHeading?(): Control | null })
        | undefined;
      const heading = title?.getHeading?.();
      if (!heading?.isA('sap.m.Title')) return;
      const texts = (
        base.getAppComponent().getModel('i18n') as ResourceModel | undefined
      )?.getResourceBundle() as ResourceBundle | undefined;
      const text = texts?.getText(list.heading);
      if (text) (heading as Title).setText(text);
    },
    viewState: {
      onAfterStateApplied(this: ListTitle, before: Promise<unknown>[]) {
        const id = this.getView().getId();
        const list = LISTS[id.split('::').pop() ?? ''];
        if (!list || restored.has(id)) return;
        restored.add(id);
        const { base } = this as unknown as {
          base: { viewState: ViewState; getExtensionAPI(): ExtensionAPI };
        };
        before.push(restore(list.address, base.viewState, base.getExtensionAPI()));
      },
    },
    onExit(this: ListTitle) {
      const id = this.getView().getId();
      restored.delete(id);
      listening.get(id)?.();
      listening.delete(id);
    },
  };
}
