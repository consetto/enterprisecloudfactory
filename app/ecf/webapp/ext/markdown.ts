import loadEditor from './loadEditor';

interface MarkdownModule {
  render(text: string): string;
}

let loaded: Promise<(text: string) => string> | undefined;

/** Whether a file is Markdown, by its name. */
export const isMarkdown = (path: string): boolean => /\.(md|markdown)$/i.test(path);

/**
 * What turns Markdown into HTML that is safe to show, loaded once and only when a page shows a
 * Markdown file. It is built as a browser module from editor/markdown.js, which says what it
 * removes.
 */
export function markdownOf(): Promise<(text: string) => string> {
  if (loaded) return loaded;
  const loading = (async () => {
    const folder = new URL(sap.ui.require.toUrl('ecf/ui/editor'), document.baseURI).href;
    const { render } = await loadEditor<MarkdownModule>(`${folder}/markdown.js`);
    return render;
  })();
  loaded = loading;
  // A load that failed is not kept: the next file tries again.
  loading.catch(() => {
    if (loaded === loading) loaded = undefined;
  });
  return loading;
}
