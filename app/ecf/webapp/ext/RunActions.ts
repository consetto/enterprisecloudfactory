import type ResourceBundle from 'sap/base/i18n/ResourceBundle';
import type ExtensionAPI from 'sap/fe/templates/ObjectPage/ExtensionAPI';
import MessageBox from 'sap/m/MessageBox';
import type Context from 'sap/ui/model/odata/v4/Context';
import type ODataModel from 'sap/ui/model/odata/v4/ODataModel';
import type ResourceModel from 'sap/ui/model/resource/ResourceModel';
import call from '../call';

const SERVICE = '/odata/v4/run/';

const read = <T>(path: string): Promise<T> => call.read<T>(`${SERVICE}${path}`);

/**
 * Starts a run for a work item by hand: the dialog of the action, with its value helps, and the
 * list read again when the run is there. An action of the list's own, so that it is shown only
 * to the roles that may start a run (manifest).
 */
export async function startRun(this: ExtensionAPI): Promise<void> {
  const texts = (this.getModel('i18n') as ResourceModel).getResourceBundle() as ResourceBundle;
  try {
    await this.getEditFlow().invokeAction('start', {
      model: this.getModel() as ODataModel,
      label: texts.getText('startRun'),
    });
  } catch {
    // Closed without starting, or refused: the dialog has said why.
    return;
  }
  await this.refresh();
}

/** Opens the change of the run: its pull request with the findings at their lines. */
export function showChange(this: ExtensionAPI, context?: Context): void {
  const run = context ?? (this.getBindingContext() as Context | undefined);
  const id = run?.getProperty('ID') as string | undefined;
  if (id) void this.getRouting().navigateToRoute('RunChange', { key: id });
}

/**
 * Attaches a pull request to the run: the dialog of the action, in which the person chooses among
 * the open pull requests of the repository of the project. Where there is none, the page says so
 * instead of showing a list with nothing in it.
 */
export async function attachPullRequest(this: ExtensionAPI, context?: Context): Promise<void> {
  const run = context ?? (this.getBindingContext() as Context | undefined);
  if (!run) return;
  const texts = (this.getModel('i18n') as ResourceModel).getResourceBundle() as ResourceBundle;
  try {
    const project = (await run.requestProperty('project_ID')) as string;
    const key = encodeURIComponent(project);
    const open = await read<{ value: unknown[] }>(
      `OpenPullRequests?$filter=project eq '${key}'&$select=number&$top=1`,
    );
    if (open.value.length === 0) {
      const { repository, branch } = await read<{ repository: string; branch: string | null }>(
        `Projects('${key}')?$select=repository,branch`,
      );
      const workItem = (await run.requestProperty('displayId')) as string;
      MessageBox.information(
        texts.getText('attachNone', [repository, branch ?? '', workItem]) ?? '',
        {
          title: texts.getText('attachNoneTitle'),
        },
      );
      return;
    }
  } catch (error) {
    MessageBox.error(call.problemText(error, (key) => texts.getText(key) ?? key));
    return;
  }
  await this.getEditFlow().invokeAction('RunService.attachPullRequest', {
    contexts: run,
    label: texts.getText('attachPullRequest'),
  });
}
