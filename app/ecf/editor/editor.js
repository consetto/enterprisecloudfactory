// The editor as ECF needs it for a diff that is read (spike SP-5): the core, the diff view,
// search, hover and folding, and the languages of an ABAP repository.
import * as monaco from 'monaco-esm/editor/editor.api.js';
import 'monaco-esm/editor/browser/widget/codeEditor/codeEditorWidget.js';
import 'monaco-esm/editor/browser/widget/diffEditor/diffEditor.contribution.js';
import 'monaco-esm/base/browser/ui/codicons/codicon/codicon.css';
import 'monaco-esm/features/find/register.js';
import 'monaco-esm/editor/contrib/folding/browser/folding.js';
import 'monaco-esm/editor/contrib/hover/browser/hoverContribution.js';
import 'monaco-esm/editor/contrib/clipboard/browser/clipboard.js';
import 'monaco-esm/editor/contrib/wordHighlighter/browser/wordHighlighter.js';
import 'monaco-esm/languages/definitions/abap/register.js';
import 'monaco-esm/languages/definitions/xml/register.js';
import 'monaco-esm/languages/definitions/yaml/register.js';
import 'monaco-esm/languages/definitions/markdown/register.js';

/**
 * Tells the editor where its worker is: a file of the same origin. Left to itself it starts the
 * worker from a `blob:` address, which the content security policy of ECF does not allow.
 */
export function useWorkerAt(url) {
  self.MonacoEnvironment = {
    getWorker: (_id, label) => new Worker(url, { name: label, type: 'module' }),
  };
}

export { monaco };
