import type * as Monaco from 'monaco-editor';
import type ResourceBundle from 'sap/base/i18n/ResourceBundle';
import PageController from 'sap/fe/core/PageController';
import type Button from 'sap/m/Button';
import type Link from 'sap/m/Link';
import type ListBase from 'sap/m/ListBase';
import MessageBox from 'sap/m/MessageBox';
import type Page from 'sap/m/Page';
import type Event from 'sap/ui/base/Event';
import DateFormat from 'sap/ui/core/format/DateFormat';
import type HTML from 'sap/ui/core/HTML';
import JSONModel from 'sap/ui/model/json/JSONModel';
import type ResourceModel from 'sap/ui/model/resource/ResourceModel';
import arrival from '../arrival';
import call from '../call';
import idle from '../idle';
import nav from '../nav';
import { editorOf, editorTheme } from './editor';
import { languageOf } from './languages';
import { isMarkdown, markdownOf } from './markdown';

const SERVICE = '/odata/v4/run/';
/** More entries than a list of a model shows unless told otherwise. */
const MOST_ENTRIES = 5000;
/** How often the page asks where the feature stands, while a run for it is not ended. */
const EVERY_MS = 30_000;

/** The page of a feature, as the backend returns it (`Features(<id>)/page()`). */
interface FeatureFile {
  path: string;
  change: 'added' | 'modified' | 'removed' | 'renamed';
  pullRequests: number[];
  pending: boolean;
}
interface FeaturePage {
  feature: { id: string; displayId: string; title: string; asOf: string; [name: string]: unknown };
  requirements: { id: string; displayId: string; title: string; statusText: string | null }[];
  standing: { run: string; statusText: string; asked: string | null; ended: boolean } | null;
  code: { repository: string | null; branch: string | null; files: FeatureFile[]; notes: string[] };
  pullRequests: { number: number; url: string; state: string; branch: string }[];
  deployments: {
    system: string;
    role: string;
    commit: string;
    transport: string | null;
    at: string;
    checks: string;
    state: 'deployed' | 'restored';
  }[];
  runs: { id: string; displayId: string; statusText: string; startedAt: string }[];
  check: {
    run: string;
    at: string;
    overall: {
      result: 'passed' | 'failed' | 'incomplete' | 'running' | 'stuck' | 'cancelled';
      by: 'system' | 'review' | 'git' | null;
    };
    outcome: 'passed' | 'blocked' | 'incomplete';
    title: string;
    system: string;
    transports: {
      id: string;
      origin: string;
      found: boolean;
      owner: string | null;
      released: boolean | null;
    }[];
    /** Set when a later deployment wrote into a transport request of the check. */
    outdated: {
      at: string;
      run: string;
      runDisplayId: string;
      request: string;
      objects: number;
    } | null;
    /** Set when a person continued the check without the AI review, which was declined. */
    reviewedBy: { by: string; note: string; at: string } | null;
    findings: { severity: string; check: string; object: string | null; message: string }[];
    notChecked: string[];
    notes: string[];
    review: {
      outcome: 'passed' | 'blocked' | 'incomplete';
      verdict: string | null;
      summary: string | null;
      requirements: { displayId: string; title: string }[];
      criteria: { criterion: string; state: string; evidence: string }[];
      notRead: string[];
      notGiven: string[];
      notReviewed: string[];
    } | null;
    git: {
      outcome: 'passed' | 'blocked' | 'incomplete';
      title: string;
      pullRequest: { number: number; url: string } | null;
    } | null;
  } | null;
  /** Whether a check of the feature is under way. */
  checking: boolean;
  /** Whether the person may have the feature checked now. */
  canCheck: boolean;
}
interface FileView {
  path: string;
  branch: string;
  head: string | null;
  content: string | null;
  note: string | null;
  versions: {
    commit: string;
    message: string;
    author: string;
    at: string;
    pullRequest: number | null;
  }[];
}
interface VersionView {
  content: string | null;
  note: string | null;
}

/** The key of the version "as the main branch holds it". */
const HEAD = 'head';
const PULL_LOOK: Record<string, string> = { open: 'Warning', merged: 'Success', closed: 'None' };

/** What the page holds beside its controls. One page of this kind is shown at a time. */
const held: {
  monaco?: typeof Monaco;
  editor?: Monaco.editor.IStandaloneDiffEditor;
  feature?: string;
  path?: string;
  /** The commit of the branch the file shown was read at. */
  head?: string | null;
  /** The pull requests of the feature and their states, as the page read them last. */
  pulls?: string;
  /** The source of the file shown, by version. */
  sources: Map<string, VersionView>;
  /** How the person wants a Markdown file shown: as a page, until they choose its source. */
  mode: 'formatted' | 'source';
} = { sources: new Map(), mode: 'formatted' };

/** The feature the address names: `#/Features('<id>')`. */
const idOfAddress = (): string | null =>
  /Features\('?([0-9A-Za-z-]{1,36})'?\)/.exec(window.location.hash)?.[1] ?? null;

/** A text as a key or a parameter in an address of the service. */
const quoted = (text: string) => `'${encodeURIComponent(text.replaceAll("'", "''"))}'`;

/**
 * The page of a feature (requirements D58): the feature as Cloud ALM has it, its requirements,
 * the files changed for it as the main branch holds them, with their versions and a comparison
 * of any two, and where the feature is deployed.
 *
 * @namespace ecf.ui.ext
 */
export default class FeatureController extends PageController {
  private text(key: string, ...values: string[]): string {
    const texts = (
      this.getAppComponent().getModel('i18n') as ResourceModel
    ).getResourceBundle() as ResourceBundle;
    return texts.getText(key, values) ?? key;
  }

  /** The result of a check as its line says it: of an outdated check, what it was. */
  private wasWhenOutdated(outdated: boolean, result: string): string {
    return outdated ? this.text('featCheckOutdatedWas', result) : result;
  }

  private word(prefix: string, code: string): string {
    const key = `${prefix}.${code}`;
    const found = this.text(key);
    return found === key ? code : found;
  }

  private model(): JSONModel {
    const view = this.getView();
    let model = view?.getModel('page') as JSONModel | undefined;
    if (!model) {
      model = new JSONModel({ loading: true, state: '', heading: '' });
      // Every file of the feature is listed, not the first hundred.
      model.setSizeLimit(MOST_ENTRIES);
      view?.setModel(model, 'page');
    }
    return model;
  }

  private when(time: string | null | undefined): string {
    if (!time) return '';
    return DateFormat.getDateTimeInstance({ style: 'medium' }).format(new Date(time));
  }

  private timer: number | undefined;

  /**
   * The page stays alive when the person leaves it: each visit shows the feature of its
   * address, as it is then. Another visit of the same feature keeps the file that was shown.
   */
  private readonly onAddress = (): void => {
    if (idOfAddress()) void this.show(idOfAddress() === held.feature, true);
  };

  /** Stops listening for a person who opens the page. */
  private left: () => void = () => {};

  onInit(): void {
    super.onInit();
    const shown = this.byId('feature') as Page;
    this.left = arrival.watch(
      () => idOfAddress() !== null,
      () => shown.getDomRef(),
      () => shown.scrollTo(0, 0),
    );
    this.model().setProperty('/state', this.text('featLoading'));
    void this.show();
    window.addEventListener('hashchange', this.onAddress);
    // While a run for the feature is not ended, the page follows it: where it stands, its pull
    // requests, its check. The file the person reads stays as it is.
    this.timer = window.setInterval(() => {
      const following = this.model().getProperty('/following') === true;
      if (following && idOfAddress() === held.feature && idle.attended()) void this.show(true);
    }, EVERY_MS);
  }

  onExit(): void {
    window.removeEventListener('hashchange', this.onAddress);
    this.left();
    window.clearInterval(this.timer);
    const shown = held.editor?.getModel();
    held.editor?.dispose();
    shown?.original.dispose();
    shown?.modified.dispose();
    held.editor = undefined;
    held.feature = undefined;
    held.path = undefined;
    held.sources = new Map();
  }

  onBack(): void {
    nav.back('/Features');
  }

  /** A link to another page of the application. */
  onGo(event: Event): void {
    const hash = (event.getSource() as Link).getBindingContext('page')?.getProperty('hash');
    if (typeof hash === 'string')
      nav.follow(event as unknown as Parameters<typeof nav.follow>[0], hash);
  }

  onRefresh(): void {
    void this.show();
  }

  /** Has the feature checked again, as when it was set to tested: a run for the feature. */
  async onCheckAgain(): Promise<void> {
    const id = idOfAddress();
    if (!id) return;
    // Busy until the answer is there: a second press would ask for a second check.
    const button = this.byId('checkAgain') as Button | undefined;
    if (button?.getBusy()) return;
    button?.setBusy(true);
    try {
      await call.act(SERVICE, 'start', { kind: 'feature', workItem: id });
      await this.show(true);
    } catch (error) {
      MessageBox.error(
        call.noAnswer(error)
          ? this.text('featNotChecked')
          : call.problemText(error, (key) => this.text(key)),
      );
    } finally {
      button?.setBusy(false);
    }
  }

  onRun(): void {
    const run = this.model().getProperty('/run') as string | undefined;
    if (run) nav.to(`/Runs(${run})`);
  }

  /** The place for the editor is in the page: create the editor there and show the file. */
  async onHost(): Promise<void> {
    const host = (this.byId('host') as HTML).getDomRef() as HTMLElement | null;
    if (!host) return;
    if (held.editor && host.contains(held.editor.getContainerDomNode())) return;
    if (host.dataset.filling) return;
    host.dataset.filling = 'yes';
    let monaco: typeof Monaco;
    try {
      monaco = await editorOf();
    } catch {
      // Said, and tried again when the place for the editor is drawn the next time.
      delete host.dataset.filling;
      this.model().setProperty('/fileNote', this.text('editorNotLoaded'));
      return;
    }
    held.editor?.dispose();
    held.monaco = monaco;
    held.editor = monaco.editor.createDiffEditor(host, {
      readOnly: true,
      originalEditable: false,
      automaticLayout: true,
      renderSideBySide: false,
      minimap: { enabled: false },
      scrollBeyondLastLine: false,
      theme: editorTheme(),
    });
    delete host.dataset.filling;
    this.render();
  }

  /** The place for a Markdown file as a page is in the page: fill it again. */
  onFormattedHost(): void {
    this.render();
  }

  /** The person chose how a Markdown file is shown; the choice holds for the next file too. */
  onViewMode(): void {
    held.mode = this.model().getProperty('/viewMode') === 'source' ? 'source' : 'formatted';
    this.render();
  }

  /**
   * Reads a function of the feature, which answers JSON as text.
   *
   * @throws {CallError} When the backend refused, failed or did not answer.
   */
  private async read<T>(path: string): Promise<T> {
    const answer = await call.read<{ value: string }>(`${SERVICE}${path}`);
    return JSON.parse(answer.value) as T;
  }

  /** What to say about a read that did not work. */
  private problem(error: unknown, notThere: string): string {
    return call.problemText(error, (key) => this.text(key), notThere);
  }

  /**
   * Reads the feature of the address and shows it.
   *
   * @param quiet The same feature is shown already: what the person reads stays, the file
   *   and the versions compared, and a read that fails changes nothing.
   * @param returned The person came back to the page: the branch may hold another version of
   *   the file by now.
   */
  private async show(quiet = false, returned = false): Promise<void> {
    const id = idOfAddress();
    if (!id) return;
    const model = this.model();
    const before = model.getData() as Record<string, unknown>;
    const follows = quiet && id === held.feature && before.loading === false;
    if (!follows) {
      model.setData({ loading: true, state: this.text('featLoading'), heading: '' });
    }
    held.feature = id;
    let page: FeaturePage;
    try {
      page = await this.read<FeaturePage>(`Features(${quoted(id)})/page()`);
    } catch (error) {
      if (idOfAddress() !== id || follows) return;
      model.setData({
        loading: true,
        state: this.problem(error, 'featNotFound'),
        heading: '',
        // A failure of the backend may pass: the page offers to read again.
        again: call.noAnswer(error),
      });
      return;
    }
    if (idOfAddress() !== id) return;
    // The file to start with: the first that is source code, where there is one.
    const first =
      page.code.files.find((file) => /\.(abap|asddls|asbdef|cds)$/i.test(file.path)) ??
      page.code.files[0];
    const keep = page.code.files.some((file) => file.path === held.path) ? held.path : first?.path;
    const standing = page.standing
      ? page.standing.asked && !page.standing.ended
        ? this.text('reqStandingAsks', page.standing.statusText, page.standing.asked)
        : page.standing.statusText
      : '';
    model.setData({
      loading: false,
      heading: page.feature.displayId,
      feature: page.feature,
      asOf: this.text('reqAsOf', this.when(page.feature.asOf)),
      standing,
      run: page.standing?.run ?? null,
      requirements: page.requirements.map((requirement) => ({
        ...requirement,
        hash: `/Requirements('${requirement.id}')`,
        href: `#/Requirements('${requirement.id}')`,
      })),
      codeTitle:
        page.code.repository && page.code.branch
          ? this.text('featCodeIn', page.code.repository, page.code.branch)
          : this.text('featCode'),
      code: {
        notes: page.code.notes,
        files: page.code.files.map((file) => {
          const cut = file.path.lastIndexOf('/');
          return {
            ...file,
            name: file.path.slice(cut + 1),
            folder: cut < 0 ? '' : file.path.slice(0, cut),
            info: file.pending ? this.text('featPending') : this.word('change', file.change),
            infoState: file.pending ? 'Warning' : 'None',
            selected: file.path === keep,
          };
        }),
      },
      // Whether a run for the feature is under way: the page then reads again by itself.
      following: (page.standing !== null && !page.standing.ended) || page.checking === true,
      // What the person chose and reads stays when the page only follows the feature.
      versions: follows ? before.versions : [],
      others: follows ? before.others : [],
      shownKey: follows ? before.shownKey : HEAD,
      otherKey: follows ? before.otherKey : '',
      fileNote: follows ? before.fileNote : '',
      markdown: follows ? before.markdown : false,
      viewMode: follows ? before.viewMode : held.mode,
      pullRequests: page.pullRequests.map((pull) => ({
        ...pull,
        label: this.text('changePull', String(pull.number)),
        stateText: this.word('pull', pull.state),
        look: PULL_LOOK[pull.state] ?? 'None',
      })),
      deployments: page.deployments.map((deployment) => ({
        system: deployment.system,
        stateText: this.word('deployed', deployment.state),
        look: deployment.state === 'deployed' ? 'Success' : 'None',
        detail: [
          this.word('role', deployment.role),
          this.text('featCommit', deployment.commit.slice(0, 10)),
          deployment.transport ? this.text('featTransport', deployment.transport) : '',
          this.when(deployment.at),
        ]
          .filter((part) => part !== '')
          .join(' · '),
      })),
      runs: page.runs.map((run) => ({
        ...run,
        started: this.when(run.startedAt),
        hash: `/Runs(${run.id})`,
        href: `#/Runs(${run.id})`,
      })),
      // The check can be asked for, or one is under way already: said beside the note that
      // the check is outdated.
      canCheck: page.canCheck === true,
      checking: page.checking === true,
      check: page.check && {
        // A check a later deployment made outdated: what its request holds now, it did not see.
        outdated: page.check.outdated && {
          text: this.text(
            page.check.outdated.runDisplayId ? 'featCheckOutdated' : 'featCheckOutdatedByARun',
            this.when(page.check.at),
            String(page.check.outdated.objects),
            page.check.outdated.request,
            this.when(page.check.outdated.at),
            page.check.outdated.runDisplayId,
          ),
          href: `#/Runs(${page.check.outdated.run})`,
        },
        // The result of the whole check, as the link in Cloud ALM says it, and the step that
        // decided it when it is no pass. Of a check that is outdated it is what was, not what is.
        overallText: this.wasWhenOutdated(
          page.check.outdated !== null,
          this.text(
            {
              passed: 'featCheckOverallPassed',
              failed: page.check.overall.by ? 'featCheckOverallFailedBy' : 'featCheckOverallFailed',
              incomplete: page.check.overall.by
                ? 'featCheckOverallIncompleteBy'
                : 'featCheckOverallIncomplete',
              running: 'featCheckOverallRunning',
              stuck: 'featCheckOverallStuck',
              cancelled: 'featCheckOverallCancelled',
            }[page.check.overall.result],
            page.check.overall.by
              ? this.text(
                  {
                    system: 'featCheckStepSystem',
                    review: 'featCheckStepReview',
                    git: 'featCheckStepGit',
                  }[page.check.overall.by],
                )
              : '',
          ),
        ),
        overallLook: page.check.outdated
          ? 'Warning'
          : {
              passed: 'Success',
              failed: 'Error',
              incomplete: 'Warning',
              running: 'Information',
              stuck: 'Warning',
              cancelled: 'None',
            }[page.check.overall.result],
        title: page.check.title,
        look:
          page.check.outcome === 'passed'
            ? 'Success'
            : page.check.outcome === 'blocked'
              ? 'Error'
              : 'Warning',
        whenText: this.text('featCheckAt', this.when(page.check.at)),
        href: `#/Runs(${page.check.run})`,
        // No AI reviewed the code: a person continued the check without the review. Their note
        // is shown as the text it is.
        reviewedBy: page.check.reviewedBy && {
          text: this.text(
            'featCheckReviewedBy',
            page.check.reviewedBy.by,
            this.when(page.check.reviewedBy.at),
          ),
          note: page.check.reviewedBy.note,
        },
        transports: page.check.transports.map((transport) => ({
          id: transport.id,
          stateText: this.text(
            !transport.found
              ? 'featCheckMissing'
              : transport.released
                ? 'featCheckReleased'
                : 'featCheckOpen',
          ),
          look: transport.found ? 'None' : 'Error',
          detail: [
            this.text(
              transport.origin === 'assigned'
                ? 'featCheckOriginAssigned'
                : transport.origin === 'reference'
                  ? 'featCheckOriginReference'
                  : 'featCheckOriginEcf',
            ),
            transport.owner ? this.text('featCheckOwner', transport.owner) : '',
          ]
            .filter((part) => part !== '')
            .join(' · '),
        })),
        findings: page.check.findings.map((finding) => ({
          ...finding,
          object: finding.object ?? '',
          severityText: this.text(
            finding.severity === 'error'
              ? 'featCheckError'
              : finding.severity === 'warning'
                ? 'featCheckWarning'
                : 'featCheckInfo',
          ),
          look:
            finding.severity === 'error'
              ? 'Error'
              : finding.severity === 'warning'
                ? 'Warning'
                : 'None',
        })),
        remarks: [
          ...page.check.notChecked,
          ...page.check.notes,
          ...(page.check.review?.notRead ?? []),
          // Why a review counts as incomplete although ECF gave it everything.
          ...(page.check.review?.notReviewed ?? []).map((entry) =>
            this.text('featCheckNotReviewed', entry),
          ),
        ].map((text) => ({ text })),
        git: page.check.git && {
          title: page.check.git.title,
          look:
            page.check.git.outcome === 'passed'
              ? 'Success'
              : page.check.git.outcome === 'blocked'
                ? 'Error'
                : 'Warning',
          pullText: page.check.git.pullRequest
            ? this.text('featCheckGitPull', String(page.check.git.pullRequest.number))
            : '',
          pullHref: page.check.git.pullRequest?.url ?? '',
        },
        review: page.check.review && {
          outcomeText: this.text(
            page.check.review.outcome === 'passed'
              ? 'featCheckReviewPassed'
              : page.check.review.outcome === 'blocked'
                ? 'featCheckReviewBlocked'
                : 'featCheckReviewIncomplete',
          ),
          look:
            page.check.review.outcome === 'passed'
              ? 'Success'
              : page.check.review.outcome === 'blocked'
                ? 'Error'
                : 'Warning',
          against: this.text(
            'featCheckReviewAgainst',
            page.check.review.requirements.map((requirement) => requirement.displayId).join(', ') ||
              this.text('featCheckReviewNothing'),
          ),
          summary: page.check.review.summary ?? '',
          notGiven: (page.check.review.notGiven ?? []).map((text) => ({ text })),
          criteria: page.check.review.criteria.map((entry) => ({
            stateText: this.text(
              entry.state === 'met'
                ? 'featCheckMet'
                : entry.state === 'not-met'
                  ? 'featCheckNotMet'
                  : 'featCheckCannotTell',
            ),
            look:
              entry.state === 'met' ? 'Success' : entry.state === 'not-met' ? 'Error' : 'Warning',
            text: `${entry.criterion}: ${entry.evidence}`,
          })),
        },
      },
    });
    // The file shown stays while the page only follows; a file that is gone gives way.
    const pulls = page.pullRequests.map((pull) => `${pull.number} ${pull.state}`).join();
    const merged = pulls !== held.pulls;
    held.pulls = pulls;
    if (keep && !(follows && keep === held.path)) await this.open(keep);
    // What the branch holds of it may have changed: since the person was here last, or because
    // a pull request of the feature was merged while they are.
    else if (keep && (returned || merged)) await this.openAgain(keep);
  }

  /**
   * Reads the file that is shown once more, and shows it when the branch holds another version
   * by now. The version the person chose, and the one they compare with, stay chosen.
   */
  private async openAgain(path: string): Promise<void> {
    const id = held.feature;
    if (!id) return;
    let file: FileView;
    try {
      file = await this.read<FileView>(`Features(${quoted(id)})/file(path=${quoted(path)})`);
    } catch {
      // What is shown stays; the next visit asks again.
      return;
    }
    if (held.path !== path || held.feature !== id || file.head === held.head) return;
    const before = held.sources.get(HEAD);
    this.take(file);
    // Drawn again only for another text: the person may be in the middle of it.
    if (before?.content !== file.content || before?.note !== file.note) this.render();
  }

  /** Keeps a file as it was read, and offers its versions. */
  private take(file: FileView): void {
    const model = this.model();
    held.head = file.head;
    held.sources.set(HEAD, { content: file.content, note: file.note });
    const versions = file.versions.map((version) => ({
      key: version.commit,
      text:
        version.pullRequest !== null
          ? version.message
          : [this.when(version.at), version.message, version.author, version.commit.slice(0, 7)]
              .filter((part) => part !== '')
              .join(' · '),
    }));
    model.setProperty('/versions', [
      { key: HEAD, text: this.text('featHead', file.branch) },
      ...versions,
    ]);
    model.setProperty('/others', [{ key: '', text: this.text('featNothing') }, ...versions]);
  }

  /** Another file was chosen in the list. */
  onFile(event: Event): void {
    const item = (event.getSource() as ListBase).getSelectedItem();
    const path = item?.getBindingContext('page')?.getProperty('path') as string | undefined;
    if (path) void this.open(path);
  }

  /** Reads a file of the feature with its versions and shows it as the main branch holds it. */
  private async open(path: string): Promise<void> {
    const id = held.feature;
    if (!id) return;
    held.path = path;
    held.head = undefined;
    held.sources = new Map();
    const model = this.model();
    let file: FileView | undefined;
    let failed = '';
    try {
      file = await this.read<FileView>(`Features(${quoted(id)})/file(path=${quoted(path)})`);
    } catch (error) {
      failed = this.problem(error, 'featNoFile');
    }
    if (held.path !== path || held.feature !== id) return;
    if (!file) {
      held.sources.set(HEAD, { content: null, note: failed });
      model.setProperty('/versions', [{ key: HEAD, text: this.text('featHead', '') }]);
      model.setProperty('/others', [{ key: '', text: this.text('featNothing') }]);
    } else {
      this.take(file);
    }
    model.setProperty('/shownKey', HEAD);
    model.setProperty('/otherKey', '');
    this.render();
  }

  /** Another version was chosen to show or to compare with. */
  async onVersion(): Promise<void> {
    const id = held.feature;
    const path = held.path;
    if (!id || !path) return;
    const model = this.model();
    const wanted = [model.getProperty('/shownKey'), model.getProperty('/otherKey')] as string[];
    for (const key of wanted) {
      if (key === '' || held.sources.has(key)) continue;
      let version: VersionView;
      try {
        version = await this.read<VersionView>(
          `Features(${quoted(id)})/version(path=${quoted(path)},commit=${quoted(key)})`,
        );
      } catch (error) {
        // Not kept: the version is asked for again when it is chosen again.
        if (held.path !== path) return;
        model.setProperty('/fileNote', this.problem(error, 'featNoFile'));
        return;
      }
      if (held.path !== path) return;
      held.sources.set(key, version);
    }
    this.render();
  }

  /** Shows the version chosen: alone, or beside the one it is compared with. */
  private render(): void {
    const { monaco, editor, path } = held;
    if (!monaco || !editor || !path) return;
    const model = this.model();
    const shown = held.sources.get(model.getProperty('/shownKey') as string);
    const otherKey = model.getProperty('/otherKey') as string;
    const other = otherKey === '' ? undefined : held.sources.get(otherKey);
    if (!shown) return;
    const comparing = other !== undefined;
    const language = languageOf(path);
    const before = editor.getModel();
    editor.updateOptions({
      renderSideBySide: comparing,
      hideUnchangedRegions: { enabled: comparing },
      renderOverviewRuler: comparing,
    });
    // Alone, one column of line numbers is enough.
    editor.getOriginalEditor().updateOptions({ lineNumbers: comparing ? 'on' : 'off' });
    // Alone, the version is shown against itself: a diff without a difference is the source.
    editor.setModel({
      original: monaco.editor.createModel(
        (comparing ? other.content : shown.content) ?? '',
        language,
      ),
      modified: monaco.editor.createModel(shown.content ?? '', language),
    });
    before?.original.dispose();
    before?.modified.dispose();
    model.setProperty('/fileNote', [shown.note, other?.note].filter(Boolean).join(' '));

    // A Markdown file is shown as a page, unless the person chose its source or compares two
    // versions, which is a comparison of lines.
    const markdown = isMarkdown(path);
    const formatted = markdown && !comparing && held.mode === 'formatted';
    model.setProperty('/markdown', markdown);
    model.setProperty('/viewMode', markdown && comparing ? 'source' : held.mode);
    const source = (this.byId('host') as HTML).getDomRef() as HTMLElement | null;
    const pane = (this.byId('formatted') as HTML).getDomRef() as HTMLElement | null;
    if (!source || !pane) return;
    source.hidden = formatted;
    pane.hidden = !formatted;
    if (formatted) void this.format(pane, path, shown.content ?? '');
  }

  /** Fills the pane with the file as a page, when it is still the file that is shown. */
  private async format(pane: HTMLElement, path: string, text: string): Promise<void> {
    if (pane.dataset.path === path && pane.dataset.text === text) return;
    let html: string;
    try {
      html = (await markdownOf())(text);
    } catch {
      // Without what formats it, the source is what can be shown.
      held.mode = 'source';
      this.render();
      return;
    }
    if (held.path !== path) return;
    // Made safe by what formats it: nothing in it but text and structure (editor/markdown.js).
    pane.innerHTML = html;
    pane.dataset.path = path;
    pane.dataset.text = text;
    pane.scrollTop = 0;
  }
}
