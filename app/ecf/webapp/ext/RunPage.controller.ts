import type ExtensionAPI from 'sap/fe/templates/ObjectPage/ExtensionAPI';
import ControllerExtension from 'sap/ui/core/mvc/ControllerExtension';
import type Context from 'sap/ui/model/odata/v4/Context';

/** How often the page of a run reads again while the run is active (point 90). */
const EVERY_MS = 15_000;
const ENDED = ['completed', 'stopped'];

let timer: number | undefined;

/**
 * Keeps the page of a run current: a run moves while a person looks at it.
 *
 * @namespace ecf.ui.ext
 */
export default class RunPage extends ControllerExtension {
  static overrides = {
    routing: {
      onAfterBinding(this: RunPage, context: Context | null) {
        window.clearInterval(timer);
        if (!context) return;
        timer = window.setInterval(() => {
          const view = this.getView();
          const shown = view.getBindingContext() as Context | undefined;
          const path = shown?.getPath() ?? '';
          // Only while this page is what the person looks at, and nothing is being entered.
          const here = path !== '' && window.location.hash.replace(/\?.*$/, '').endsWith(path);
          if (!here || document.hidden || document.querySelector('.sapMDialogOpen')) return;
          if (ENDED.includes(shown?.getProperty('status') as string)) return;
          // The types of UI5 do not name `base`, the controller this extension belongs to.
          const base = (this as unknown as { base: { getExtensionAPI(): ExtensionAPI } }).base;
          void base.getExtensionAPI().refresh();
        }, EVERY_MS);
      },
    },
  };
}
