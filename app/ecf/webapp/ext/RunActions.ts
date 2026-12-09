import type ExtensionAPI from 'sap/fe/templates/ObjectPage/ExtensionAPI';
import type Context from 'sap/ui/model/odata/v4/Context';

/** Opens the change of the run: its pull request with the findings at their lines. */
export function showChange(this: ExtensionAPI, context?: Context): void {
  const run = context ?? (this.getBindingContext() as Context | undefined);
  const id = run?.getProperty('ID') as string | undefined;
  if (id) void this.getRouting().navigateToRoute('RunChange', { key: id });
}
