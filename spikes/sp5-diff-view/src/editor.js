// The editor as ECF needs it for a diff that is read: the core, the diff view, search, hover and
// folding, and the languages of an ABAP repository. Everything else of the editor is left out.
import * as monaco from '../node_modules/monaco-editor/esm/vs/editor/editor.api.js';
import '../node_modules/monaco-editor/esm/vs/editor/browser/widget/codeEditor/codeEditorWidget.js';
import '../node_modules/monaco-editor/esm/vs/editor/browser/widget/diffEditor/diffEditor.contribution.js';
import '../node_modules/monaco-editor/esm/vs/base/browser/ui/codicons/codicon/codicon.css';
import '../node_modules/monaco-editor/esm/vs/features/find/register.js';
import '../node_modules/monaco-editor/esm/vs/editor/contrib/folding/browser/folding.js';
import '../node_modules/monaco-editor/esm/vs/editor/contrib/hover/browser/hoverContribution.js';
import '../node_modules/monaco-editor/esm/vs/editor/contrib/clipboard/browser/clipboard.js';
import '../node_modules/monaco-editor/esm/vs/editor/contrib/wordHighlighter/browser/wordHighlighter.js';
import '../node_modules/monaco-editor/esm/vs/languages/definitions/abap/register.js';
import '../node_modules/monaco-editor/esm/vs/languages/definitions/xml/register.js';
import '../node_modules/monaco-editor/esm/vs/languages/definitions/yaml/register.js';
import '../node_modules/monaco-editor/esm/vs/languages/definitions/markdown/register.js';

/**
 * Tells the editor where its worker is: a file of the same origin, so that the page needs no
 * permission for workers from `blob:` addresses.
 */
export function useWorkerAt(url) {
  self.MonacoEnvironment = {
    getWorker: (_id, label) => new Worker(url, { name: label, type: 'module' }),
  };
}

export { monaco };
