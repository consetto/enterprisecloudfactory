import type ResourceBundle from 'sap/base/i18n/ResourceBundle';
import type Title from 'sap/m/Title';
import type Control from 'sap/ui/core/Control';
import ControllerExtension from 'sap/ui/core/mvc/ControllerExtension';
import type ResourceModel from 'sap/ui/model/resource/ResourceModel';

/** The text of the heading of each list, by the name of its page in the manifest. */
const HEADING: Record<string, string> = {
  Work: 'navWork',
  RunsList: 'navRuns',
  RequirementsList: 'navRequirements',
  FeaturesList: 'navFeatures',
  PullRequests: 'navPullRequests',
};

/**
 * Gives every list its own heading. Fiori elements shows the name of the application above a
 * list that has no saved views, the same on every list, and has no setting for another text;
 * the frame of ECF shows that name already.
 *
 * @namespace ecf.ui.ext
 */
export default class ListTitle extends ControllerExtension {
  static overrides = {
    onInit(this: ListTitle) {
      const view = this.getView();
      const key = HEADING[view.getId().split('::').pop() ?? ''];
      const title = view.byId('fe::DynamicPageTitle') as
        | (Control & { getHeading?(): Control | null })
        | undefined;
      const heading = title?.getHeading?.();
      if (!key || !heading?.isA('sap.m.Title')) return;
      // The types of UI5 do not name `base`, the controller this extension belongs to.
      const base = (
        this as unknown as { base: { getAppComponent(): { getModel(name: string): unknown } } }
      ).base;
      const texts = (
        base.getAppComponent().getModel('i18n') as ResourceModel | undefined
      )?.getResourceBundle() as ResourceBundle | undefined;
      const text = texts?.getText(key);
      if (text) (heading as Title).setText(text);
    },
  };
}
