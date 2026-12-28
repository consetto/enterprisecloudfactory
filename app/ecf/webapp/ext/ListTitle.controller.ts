import type ResourceBundle from 'sap/base/i18n/ResourceBundle';
import type ExtensionAPI from 'sap/fe/templates/ListReport/ExtensionAPI';
import type Title from 'sap/m/Title';
import type Control from 'sap/ui/core/Control';
import ControllerExtension from 'sap/ui/core/mvc/ControllerExtension';
import type ResourceModel from 'sap/ui/model/resource/ResourceModel';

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

/**
 * Gives every list its own heading. Fiori elements shows the name of the application above a
 * list that has no saved views, the same on every list, and has no setting for another text;
 * the frame of ECF shows that name already.
 *
 * And reads a list again when a person returns to it. The framework keeps the page of a list
 * and shows what it read the first time: a run that was started since would be missing.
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
    onExit(this: ListTitle) {
      const id = this.getView().getId();
      listening.get(id)?.();
      listening.delete(id);
    },
  };
}
