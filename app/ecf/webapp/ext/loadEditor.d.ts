import type * as Monaco from 'monaco-editor';

export interface EditorModule {
  monaco: typeof Monaco;
  useWorkerAt(url: string): void;
}
/** Loads a browser module of the UI's own origin: the editor, when nothing else is said. */
declare const loadEditor: <Module = EditorModule>(url: string) => Promise<Module>;
export default loadEditor;
