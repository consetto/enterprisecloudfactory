import ManagedObject from 'sap/ui/base/ManagedObject';

/**
 * A text from data, for the settings a control is created with.
 *
 * UI5 reads a text with curly braces in such settings as a binding to a model, not as text:
 * the title of a work item or the details of an audit event would be taken for an instruction
 * to the page. Whatever comes from data and is handed to the constructor of a control goes
 * through this. Texts set through a setter, bound from a model or shown by a message box need
 * it not, and would show the escape.
 */
export default function plain(value: string): string {
  return ManagedObject.escapeSettingsValue(value) as string;
}
