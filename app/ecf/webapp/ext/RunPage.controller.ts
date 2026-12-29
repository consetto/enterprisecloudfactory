import type ExtensionAPI from 'sap/fe/templates/ObjectPage/ExtensionAPI';
import ControllerExtension from 'sap/ui/core/mvc/ControllerExtension';
import type Context from 'sap/ui/model/odata/v4/Context';
import type ObjectPageLayout from 'sap/uxap/ObjectPageLayout';
import arrival from '../arrival';
import call from '../call';
import idle from '../idle';

const SERVICE = '/odata/v4/run/';
/** How often the page of a run asks whether the run has moved, while it is active (point 90). */
const EVERY_MS = 15_000;
const ENDED = ['completed', 'stopped'];

let timer: number | undefined;
/** Stops listening for a person who opens the page. */
let left: (() => void) | undefined;
/** The run the page watches, and how many lines its history had when the page last read it. */
let watched: { run: string; events: number | undefined } | undefined;

/**
 * How many lines the history of a run has: every step a run takes adds one, so the number says
 * whether the run has moved. One count in the database, where reading the page again reads
 * every table of the run.
 */
async function eventsOf(run: string): Promise<number | undefined> {
  try {
    const answer = await call.read<{ '@odata.count'?: number | string }>(
      `${SERVICE}History?$filter=run_ID eq ${run}&$count=true&$top=0`,
    );
    const count = Number(answer['@odata.count']);
    return Number.isFinite(count) ? count : undefined;
  } catch {
    // Not answered now: asked again with the next turn.
    return undefined;
  }
}

/**
 * Keeps the page of a run current: a run moves while a person looks at it. The page is read
 * again only when the run has moved.
 *
 * @namespace ecf.ui.ext
 */
export default class RunPage extends ControllerExtension {
  static overrides = {
    onInit(this: RunPage) {
      const layout = this.getView().byId('fe::ObjectPage') as ObjectPageLayout | undefined;
      if (!layout?.isA('sap.uxap.ObjectPageLayout')) return;
      left = arrival.watch(
        () => /^#?\/?Runs\([^)]*\)(\?|$)/.test(window.location.hash),
        () => layout.getDomRef(),
        // Without a section it shows its first one, from the top.
        () => layout.setSelectedSection(null as unknown as string),
      );
    },
    onExit() {
      left?.();
      left = undefined;
      window.clearInterval(timer);
      timer = undefined;
      watched = undefined;
    },
    routing: {
      onAfterBinding(this: RunPage, context: Context | null) {
        window.clearInterval(timer);
        timer = undefined;
        watched = undefined;
        if (!context) return;
        const run = /\(([0-9a-fA-F-]{36})\)$/.exec(context.getPath())?.[1];
        if (!run) return;
        const now = { run, events: undefined as number | undefined };
        watched = now;
        // Where the run stands as the page shows it now.
        void eventsOf(run).then((events) => {
          now.events = events;
        });
        timer = window.setInterval(() => {
          const view = this.getView();
          const shown = view.getBindingContext() as Context | undefined;
          const path = shown?.getPath() ?? '';
          // Only while this page is what the person looks at, and nothing is being entered.
          const here = path !== '' && window.location.hash.replace(/\?.*$/, '').endsWith(path);
          if (!here || !idle.attended() || document.querySelector('.sapMDialogOpen')) return;
          if (ENDED.includes(shown?.getProperty('status') as string)) return;
          void eventsOf(run).then((events) => {
            // Another run is watched by now, or the page was left meanwhile.
            if (watched !== now || events === undefined) return;
            const moved = now.events !== undefined && events !== now.events;
            now.events = events;
            if (!moved) return;
            // The types of UI5 do not name `base`, the controller this extension belongs to.
            const base = (this as unknown as { base: { getExtensionAPI(): ExtensionAPI } }).base;
            void base.getExtensionAPI().refresh();
          });
        }, EVERY_MS);
      },
    },
  };
}
