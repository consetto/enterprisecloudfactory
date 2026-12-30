import type * as Monaco from 'monaco-editor';
import type ResourceBundle from 'sap/base/i18n/ResourceBundle';
import PageController from 'sap/fe/core/PageController';
import type HTML from 'sap/ui/core/HTML';
import JSONModel from 'sap/ui/model/json/JSONModel';
import type ResourceModel from 'sap/ui/model/resource/ResourceModel';
import call from '../call';
import nav from '../nav';
import { editorOf, editorTheme } from './editor';
import { languageOf } from './languages';

/** The change of a run, as the backend returns it (`Runs(<id>)/change()`). */
interface Finding {
  source: string;
  severity: 'error' | 'warning' | 'info';
  check: string;
  rule: string | null;
  path: string | null;
  line: number | null;
  message: string;
  current: boolean;
}
interface ChangedFile {
  path: string;
  change: 'added' | 'modified' | 'removed' | 'renamed';
  previousPath: string | null;
  before: string | null;
  after: string | null;
  note: string | null;
}
interface Change {
  none?: string;
  repository: string;
  pullRequest: number;
  url: string;
  commit: string;
  base: string;
  files: ChangedFile[];
  findings: Finding[];
  notes: string[];
}

const SERVICE = '/odata/v4/run/';
const STYLE = { error: 'Error', warning: 'Warning', info: 'Info' } as const;
/** More entries than a list of a model shows unless told otherwise. */
const MOST_ENTRIES = 5000;
/**
 * The colours of the marks beside the scroll bar: those of the theme of the page, which UI5
 * gives as properties of the page; the colours of the light theme where it does not.
 */
const RULER = {
  error: ['--sapNegativeColor', '#bb0000'],
  warning: ['--sapCriticalColor', '#e9730c'],
  info: ['--sapInformativeColor', '#0a6ed1'],
} as const;
const rulerColour = (severity: keyof typeof RULER): string => {
  const [name, otherwise] = RULER[severity] ?? RULER.info;
  return (
    window.getComputedStyle(document.documentElement).getPropertyValue(name).trim() || otherwise
  );
};

/** What the page holds beside its controls. One page of this kind is shown at a time. */
const page: {
  monaco?: typeof Monaco;
  editor?: Monaco.editor.IStandaloneDiffEditor;
  change?: Change;
  path?: string;
  marks?: Monaco.editor.IEditorDecorationsCollection;
  zones: string[];
  resized?: Monaco.IDisposable;
  /** Whether the person asked for the unified view. */
  unified: boolean;
} = { zones: [], unified: false };

/**
 * The change of a run: the files of its pull request, each before and after, with what the
 * checks and the AI review found at the lines (requirements UI-10, UI-12, D37).
 *
 * @namespace ecf.ui.ext
 */
export default class ChangeController extends PageController {
  private texts(): ResourceBundle {
    return (
      this.getAppComponent().getModel('i18n') as ResourceModel
    ).getResourceBundle() as ResourceBundle;
  }

  private text(key: string, ...values: string[]): string {
    return this.texts().getText(key, values) ?? key;
  }

  private model(): JSONModel {
    const view = this.getView();
    let model = view?.getModel('view') as JSONModel | undefined;
    if (!model) {
      model = new JSONModel({ title: '', state: '', files: [], notes: [], general: [], placed: 0 });
      // Every file of the change and every finding is listed, not the first hundred.
      model.setSizeLimit(MOST_ENTRIES);
      view?.setModel(model, 'view');
    }
    return model;
  }

  /** The page stays alive when the person leaves it: each visit shows the run of its address. */
  private readonly onAddress = (): void => {
    if (!this.runOfAddress()) return;
    // Without the editor the page could not show the change before: it is tried again.
    if (page.editor) void this.show();
    else void this.onHost();
  };

  onInit(): void {
    super.onInit();
    this.model().setProperty('/state', this.text('changeLoading'));
    window.addEventListener('hashchange', this.onAddress);
  }

  onExit(): void {
    window.removeEventListener('hashchange', this.onAddress);
    page.resized?.dispose();
    page.resized = undefined;
    this.clear();
    page.editor?.dispose();
    page.editor = undefined;
    page.change = undefined;
    page.zones = [];
  }

  onBack(): void {
    const run = this.runOfAddress();
    nav.back(run ? `/Runs(${run.id})` : '/Runs');
  }

  /** The run and the place the address names: `#/Runs(<id>)/change?path=…&line=…`. */
  private runOfAddress(): { id: string; path: string | null; line: number | null } | null {
    const match = /Runs\(([0-9a-f-]{36})\)\/change(?:\?(.*))?$/i.exec(window.location.hash);
    if (!match) return null;
    const query = new URLSearchParams(match[2] ?? '');
    const line = Number(query.get('line'));
    return {
      id: match[1] as string,
      path: query.get('path'),
      line: Number.isInteger(line) && line > 0 ? line : null,
    };
  }

  /** The place for the editor is in the page: load the editor, then the change. */
  async onHost(): Promise<void> {
    const host = (this.byId('host') as HTML)
      .getDomRef()
      ?.querySelector('.ecfDiffHost') as HTMLElement | null;
    if (!host || host.dataset.filled) return;
    host.dataset.filled = 'yes';
    let monaco: typeof Monaco;
    try {
      monaco = await editorOf();
    } catch {
      // Said, and tried again with the next visit of the page.
      delete host.dataset.filled;
      this.model().setProperty('/state', this.text('editorNotLoaded'));
      return;
    }
    page.monaco = monaco;
    page.editor = monaco.editor.createDiffEditor(host, {
      readOnly: true,
      originalEditable: false,
      automaticLayout: true,
      renderSideBySide: true,
      glyphMargin: true,
      minimap: { enabled: false },
      scrollBeyondLastLine: false,
      hideUnchangedRegions: { enabled: true },
      theme: editorTheme(),
    });
    await this.show();
  }

  /** Reads the change of the run in the address and shows it. */
  private async show(): Promise<void> {
    const at = this.runOfAddress();
    const model = this.model();
    if (!at) return;
    model.setProperty('/state', this.text('changeLoading'));
    let change: Change;
    try {
      const answer = await call.read<{ value: string }>(`${SERVICE}Runs(${at.id})/change()`);
      change = JSON.parse(answer.value) as Change;
    } catch (error) {
      model.setProperty(
        '/state',
        call.problemText(error, (key) => this.text(key), 'changeNotThere'),
      );
      return;
    }
    if (change.none) {
      model.setData({
        title: '',
        state: `${this.text('changeNone')}: ${change.none}`,
        files: [],
        notes: [],
        general: [],
        placed: 0,
      });
      this.clear();
      return;
    }
    page.change = change;
    const count = (path: string) =>
      change.findings.filter((finding) => finding.path === path && finding.line !== null);
    const files = change.files.map((file) => {
      const findings = count(file.path);
      const worst = findings.some((finding) => finding.severity === 'error')
        ? 'Error'
        : findings.some((finding) => finding.severity === 'warning')
          ? 'Warning'
          : 'None';
      const slash = file.path.lastIndexOf('/');
      const what = this.text(
        file.change === 'added'
          ? 'changeAdded'
          : file.change === 'removed'
            ? 'changeRemoved'
            : file.change === 'renamed'
              ? 'changeRenamed'
              : 'changeModified',
      );
      return {
        path: file.path,
        name: file.path.slice(slash + 1),
        folder: `${file.path.slice(0, slash + 1)} · ${what}`,
        info:
          findings.length === 0
            ? ''
            : findings.length === 1
              ? this.text('changeFinding')
              : this.text('changeFindings', String(findings.length)),
        infoState: worst,
        selected: false,
      };
    });
    // Files with findings first, as a reader wants them; then as the provider lists them.
    files.sort((a, b) => Number(b.info !== '') - Number(a.info !== ''));
    const placed = new Set(files.map((file) => file.path));
    model.setData({
      title: this.text('changeTitle', `${change.repository} #${change.pullRequest}`),
      pull: this.text('changePull', String(change.pullRequest)),
      url: change.url,
      state: this.text('changeCommit', change.commit.slice(0, 10), change.base.slice(0, 10)),
      filesTitle: this.text('changeFiles', String(files.length)),
      files,
      notes: change.notes,
      // What has no line in a file of the change is shown beside the files.
      general: change.findings
        .filter(
          (finding) => finding.line === null || finding.path === null || !placed.has(finding.path),
        )
        .map((finding) => ({
          ...finding,
          message: `${finding.path ? `${finding.path}: ` : ''}${finding.message}`,
          check: `${finding.check}${finding.rule ? ` (${finding.rule})` : ''}`,
        })),
      placed: change.findings.filter(
        (finding) => finding.line !== null && finding.path !== null && placed.has(finding.path),
      ).length,
    });
    const start = (at.path && placed.has(at.path) ? at.path : files[0]?.path) ?? null;
    if (start) this.open(start, at.line);
    else this.clear();
  }

  private clear(): void {
    const old = page.editor?.getModel();
    page.editor?.setModel(null);
    old?.original.dispose();
    old?.modified.dispose();
    page.path = undefined;
  }

  /** Shows one file of the change, with its findings, and goes to a line when one is named. */
  private open(path: string, line: number | null = null): void {
    const { monaco, editor, change } = page;
    const file = change?.files.find((entry) => entry.path === path);
    if (!monaco || !editor || !change || !file) return;
    const model = this.model();
    const files = (model.getProperty('/files') as { path: string; selected: boolean }[]).map(
      (entry) => ({
        ...entry,
        selected: entry.path === path,
      }),
    );
    model.setProperty('/files', files);
    this.clear();
    page.path = path;
    // A file that is new or gone has one side only: side by side would leave half the width empty.
    editor.updateOptions({
      renderSideBySide: !page.unified && file.change !== 'added' && file.change !== 'removed',
    });
    const language = languageOf(path);
    const missing = file.note ? this.text('changeNoText', file.note) : '';
    editor.setModel({
      original: monaco.editor.createModel(file.before ?? '', language),
      modified: monaco.editor.createModel(file.after ?? missing, language),
    });
    const modified = editor.getModifiedEditor();
    const lines = modified.getModel()?.getLineCount() ?? 0;
    const findings = change.findings.filter(
      (finding) => finding.path === path && finding.line !== null && finding.line <= lines,
    );
    const kind = (finding: Finding) => STYLE[finding.severity] ?? 'Info';
    page.marks?.clear();
    page.marks = modified.createDecorationsCollection(
      findings.map((finding) => ({
        range: new monaco.Range(finding.line as number, 1, finding.line as number, 1),
        options: {
          isWholeLine: true,
          className: `ecfFinding${kind(finding)}`,
          glyphMarginClassName: `ecfGlyph${kind(finding)}`,
          glyphMarginHoverMessage: {
            value: `**${finding.check}**${finding.rule ? ` (${finding.rule})` : ''}: ${finding.message}`,
          },
          overviewRuler: {
            color: rulerColour(finding.severity),
            position: monaco.editor.OverviewRulerLane.Right,
          },
        },
      })),
    );
    // The text of a finding lies in a row of its own under the line, as wide as what is seen
    // of the file and as high as the text needs.
    const width = () => Math.max(240, modified.getLayoutInfo().contentWidth - 36);
    const rows: { id: string; zone: Monaco.editor.IViewZone; text: HTMLElement }[] = [];
    modified.changeViewZones((zones) => {
      for (const id of page.zones) zones.removeZone(id);
      for (const finding of findings) {
        const text = document.createElement('div');
        text.className = `ecfZone ecfZone${kind(finding)}${finding.current ? '' : ' ecfZoneEarlier'}`;
        text.textContent = `${finding.severity}, ${finding.check}${finding.rule ? ` (${finding.rule})` : ''}${finding.current ? '' : `, ${this.text('changeEarlier')}`}: ${finding.message}`;
        text.style.width = `${width()}px`;
        const node = document.createElement('div');
        node.append(text);
        const zone = { afterLineNumber: finding.line as number, heightInPx: 22, domNode: node };
        rows.push({ id: zones.addZone(zone), zone, text });
      }
    });
    page.zones = rows.map((row) => row.id);
    const fit = () => {
      if (page.path !== path) return;
      modified.changeViewZones((zones) => {
        for (const row of rows) {
          row.text.style.width = `${width()}px`;
          row.zone.heightInPx = row.text.offsetHeight + 2;
          zones.layoutZone(row.id);
        }
      });
    };
    window.requestAnimationFrame(fit);
    page.resized?.dispose();
    page.resized = modified.onDidLayoutChange(fit);
    const to = line ?? findings[0]?.line ?? null;
    if (to !== null && to <= lines) {
      // After the diff is there: the editor then knows which regions it shows.
      const once = editor.onDidUpdateDiff(() => {
        once.dispose();
        modified.revealLineInCenter(to);
        modified.setPosition({ lineNumber: to, column: 1 });
      });
    }
  }

  onFile(event: {
    getParameter(name: 'listItem'): {
      getBindingContext(model: string): { getProperty(path: string): string };
    };
  }): void {
    this.open(event.getParameter('listItem').getBindingContext('view').getProperty('path'));
  }

  onUnified(event: { getParameter(name: 'pressed'): boolean }): void {
    page.unified = event.getParameter('pressed');
    const file = page.change?.files.find((entry) => entry.path === page.path);
    page.editor?.updateOptions({
      renderSideBySide: !page.unified && file?.change !== 'added' && file?.change !== 'removed',
    });
  }

  onNext(): void {
    this.step(1);
  }

  onPrevious(): void {
    this.step(-1);
  }

  /** Goes to the finding after or before the cursor, through the files in the order of the list. */
  private step(direction: 1 | -1): void {
    const { editor, change } = page;
    if (!editor || !change) return;
    const order = (this.model().getProperty('/files') as { path: string }[]).map(
      (file) => file.path,
    );
    const all = change.findings
      .filter(
        (finding) => finding.path !== null && finding.line !== null && order.includes(finding.path),
      )
      .sort(
        (a, b) =>
          order.indexOf(a.path as string) - order.indexOf(b.path as string) ||
          (a.line as number) - (b.line as number),
      );
    if (all.length === 0) return;
    const at = editor.getModifiedEditor().getPosition()?.lineNumber ?? 0;
    const here = order.indexOf(page.path ?? '');
    const after = (finding: Finding) => {
      const file = order.indexOf(finding.path as string);
      return file > here || (file === here && (finding.line as number) > at);
    };
    const before = (finding: Finding) => {
      const file = order.indexOf(finding.path as string);
      return file < here || (file === here && (finding.line as number) < at);
    };
    const next =
      direction === 1 ? (all.find(after) ?? all[0]) : (all.findLast(before) ?? all.at(-1));
    if (!next) return;
    if (next.path !== page.path) this.open(next.path as string, next.line);
    else {
      const modified = editor.getModifiedEditor();
      modified.revealLineInCenter(next.line as number);
      modified.setPosition({ lineNumber: next.line as number, column: 1 });
      modified.focus();
    }
  }
}
