import type * as Monaco from 'monaco-editor';
import Theming from 'sap/ui/core/Theming';
import { registerCds } from './languages';
import loadEditor from './loadEditor';

let loaded: Promise<typeof Monaco> | undefined;

/** The theme of the editor that fits the theme of the page. */
export const editorTheme = (): string => (/dark|hcb/.test(Theming.getTheme()) ? 'vs-dark' : 'vs');

/**
 * The editor, loaded once for all pages that show code (requirements D37; architecture, section
 * 12.7): its module and styles from the origin of the page, its worker as a file of that origin,
 * the language of CDS, and the theme following the theme of the page.
 */
export function editorOf(): Promise<typeof Monaco> {
  if (loaded) return loaded;
  const loading = (async () => {
    const folder = new URL(sap.ui.require.toUrl('ecf/ui/editor'), document.baseURI).href;
    const { monaco, useWorkerAt } = await loadEditor(`${folder}/editor.js`);
    if (!document.querySelector('link[data-ecf-editor]')) {
      const styles = document.createElement('link');
      styles.rel = 'stylesheet';
      styles.href = `${folder}/editor.css`;
      styles.dataset.ecfEditor = 'yes';
      document.head.append(styles);
    }
    useWorkerAt(`${folder}/editor.worker.js`);
    registerCds(monaco);
    Theming.attachApplied(() => monaco.editor.setTheme(editorTheme()));
    return monaco;
  })();
  loaded = loading;
  // A load that failed is not kept: the next page that shows code tries again.
  loading.catch(() => {
    if (loaded === loading) loaded = undefined;
  });
  return loading;
}
