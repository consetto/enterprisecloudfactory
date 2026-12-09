import type * as Monaco from 'monaco-editor';

export interface EditorModule {
  monaco: typeof Monaco;
  useWorkerAt(url: string): void;
}
declare const loadEditor: (url: string) => Promise<EditorModule>;
export default loadEditor;
