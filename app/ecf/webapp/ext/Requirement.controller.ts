import type ResourceBundle from 'sap/base/i18n/ResourceBundle';
import PageController from 'sap/fe/core/PageController';
import type Button from 'sap/m/Button';
import type Link from 'sap/m/Link';
import MessageBox from 'sap/m/MessageBox';
import MessageToast from 'sap/m/MessageToast';
import type Page from 'sap/m/Page';
import type Event from 'sap/ui/base/Event';
import DateFormat from 'sap/ui/core/format/DateFormat';
import JSONModel from 'sap/ui/model/json/JSONModel';
import type ResourceModel from 'sap/ui/model/resource/ResourceModel';
import arrival from '../arrival';
import call from '../call';
import idle from '../idle';
import nav from '../nav';

const SERVICE = '/odata/v4/run/';
/** More entries than a list of a model shows unless told otherwise. */
const MOST_ENTRIES = 5000;
/** How often the page asks where the requirement stands, while a run for it is not ended. */
const EVERY_MS = 30_000;

/** The page of a requirement, as the backend returns it (`Requirements(<id>)/page()`). */
type StepState = 'done' | 'current' | 'waiting' | 'failed' | 'todo' | 'skipped' | 'stopped';
interface Review {
  verdict?: string;
  summary?: string;
  approach?: { kind?: string; reasons?: string; toConfirm?: string[] };
  feasibility?: { cleanCoreLevel?: string; effort?: string; affected?: string[]; risks?: string[] };
  findings?: { severity?: string; title?: string; detail?: string }[];
  questions?: string[];
  assumptions?: string[];
}
interface RequirementPage {
  requirement: {
    id: string;
    displayId: string;
    title: string;
    asOf: string;
    [name: string]: unknown;
  };
  progress: {
    run: string;
    template: string;
    steps: { id: string; name: string; state: StepState }[];
    statusText: string;
    asked: string | null;
    askedOf: string | null;
    detail: string | null;
    since: string | null;
    forMe: boolean;
    ended: boolean;
  } | null;
  review: { at: string; run: string; result: Review } | null;
  features: unknown[];
  runs: { id: string; template: string; statusText: string; startedAt: string }[];
  canStart: boolean;
}

/** How a step of the progress line looks: icon, colour, and whether it stands out. */
const STEP_LOOK: Record<StepState, { icon: string; look: string; strong: boolean }> = {
  done: { icon: 'sap-icon://sys-enter-2', look: 'Success', strong: false },
  current: { icon: 'sap-icon://process', look: 'Information', strong: true },
  waiting: { icon: 'sap-icon://pending', look: 'Warning', strong: true },
  failed: { icon: 'sap-icon://error', look: 'Error', strong: true },
  todo: { icon: 'sap-icon://circle-task', look: 'None', strong: false },
  skipped: { icon: 'sap-icon://less', look: 'None', strong: false },
  stopped: { icon: 'sap-icon://decline', look: 'None', strong: false },
};
const VERDICT_LOOK: Record<string, { look: string; icon: string }> = {
  ready: { look: 'Success', icon: 'sap-icon://sys-enter-2' },
  'needs-clarification': { look: 'Warning', icon: 'sap-icon://alert' },
  'not-feasible': { look: 'Error', icon: 'sap-icon://error' },
};
const FINDING_LOOK: Record<string, string> = { high: 'Error', medium: 'Warning', low: 'None' };

/** The requirement the address names: `#/Requirements('<id>')`. */
const idOfAddress = (): string | null =>
  /Requirements\('?([0-9A-Za-z-]{1,36})'?\)/.exec(window.location.hash)?.[1] ?? null;

/**
 * The page of a requirement, for people who are not technical (requirements D58): what Cloud
 * ALM says, where the requirement stands in ECF, and what the review found, in plain words.
 *
 * @namespace ecf.ui.ext
 */
export default class RequirementController extends PageController {
  private shown: string | null = null;

  private text(key: string, ...values: string[]): string {
    const texts = (
      this.getAppComponent().getModel('i18n') as ResourceModel
    ).getResourceBundle() as ResourceBundle;
    return texts.getText(key, values) ?? key;
  }

  /** A text for a code of ECF, or the code where there is none. */
  private word(prefix: string, code: string | undefined): string {
    if (!code) return '';
    const key = `${prefix}.${code}`;
    const found = this.text(key);
    return found === key ? code : found;
  }

  private model(): JSONModel {
    const view = this.getView();
    let model = view?.getModel('page') as JSONModel | undefined;
    if (!model) {
      model = new JSONModel({ loading: true, state: '', heading: '' });
      model.setSizeLimit(MOST_ENTRIES);
      view?.setModel(model, 'page');
    }
    return model;
  }

  private timer: number | undefined;

  /**
   * The page stays alive when the person leaves it: each visit shows the requirement of its
   * address.
   */
  private readonly onAddress = (): void => {
    if (idOfAddress()) void this.show();
  };

  /** Stops listening for a person who opens the page. */
  private left: () => void = () => {};

  onInit(): void {
    super.onInit();
    const shown = this.byId('requirement') as Page;
    this.left = arrival.watch(
      () => idOfAddress() !== null,
      () => shown.getDomRef(),
      () => shown.scrollTo(0, 0),
    );
    this.model().setProperty('/state', this.text('reqLoading'));
    void this.show();
    window.addEventListener('hashchange', this.onAddress);
    // While a run for the requirement is not ended, the page follows it.
    this.timer = window.setInterval(() => {
      const progress = this.model().getProperty('/progress') as RequirementPage['progress'];
      const following = progress !== null && progress !== undefined && !progress.ended;
      if (following && idOfAddress() === this.shown && idle.attended()) {
        void this.show(true, true);
      }
    }, EVERY_MS);
  }

  onExit(): void {
    window.removeEventListener('hashchange', this.onAddress);
    this.left();
    window.clearInterval(this.timer);
  }

  onBack(): void {
    nav.back('/Requirements');
  }

  /** A link to another page of the application. */
  onGo(event: Event): void {
    const hash = (event.getSource() as Link).getBindingContext('page')?.getProperty('hash');
    if (typeof hash === 'string')
      nav.follow(event as unknown as Parameters<typeof nav.follow>[0], hash);
  }

  onRefresh(): void {
    void this.show(true);
  }

  onRun(): void {
    const run = (this.model().getProperty('/progress') as RequirementPage['progress'])?.run;
    if (run) nav.to(`/Runs(${run})`);
  }

  /** Starts a run for the requirement, with the template that is active for it. */
  async onStart(): Promise<void> {
    const id = idOfAddress();
    if (!id) return;
    // Busy until the answer is there: a second press would ask for a second run.
    const button = this.byId('start') as Button | undefined;
    if (button?.getBusy()) return;
    button?.setBusy(true);
    try {
      await call.act(SERVICE, 'start', { kind: 'task', workItem: id });
      await this.show(true);
    } catch (error) {
      MessageBox.error(
        call.noAnswer(error)
          ? this.text('reqNotStarted')
          : call.problemText(error, (key) => this.text(key)),
      );
    } finally {
      button?.setBusy(false);
    }
  }

  private when(time: string | null | undefined): string {
    if (!time) return '';
    return DateFormat.getDateTimeInstance({ style: 'medium' }).format(new Date(time));
  }

  /**
   * Reads the requirement of the address and shows it.
   *
   * @param again What is shown stays until the answer is there.
   * @param quiet Nobody asked for this read: one that fails says nothing.
   */
  private async show(again = false, quiet = false): Promise<void> {
    const id = idOfAddress();
    if (!id) return;
    const model = this.model();
    if (id !== this.shown && !again) {
      model.setData({ loading: true, state: this.text('reqLoading'), heading: '' });
    }
    this.shown = id;
    let page: RequirementPage;
    try {
      const answer = await call.read<{ value: string }>(
        `${SERVICE}Requirements('${encodeURIComponent(id)}')/page()`,
      );
      page = JSON.parse(answer.value) as RequirementPage;
    } catch (error) {
      if (idOfAddress() !== id) return;
      // A read again that fails leaves what is shown: the next one may work.
      if (again && model.getProperty('/loading') === false) {
        if (!quiet) MessageToast.show(call.problemText(error, (key) => this.text(key)));
        return;
      }
      model.setData({
        loading: true,
        state: call.problemText(error, (key) => this.text(key), 'reqNotFound'),
        heading: '',
        // A failure of the backend may pass: the page offers to read again.
        again: call.noAnswer(error),
      });
      return;
    }
    // The person went on to another requirement while this one was read.
    if (idOfAddress() !== id) return;

    const progress = page.progress;
    const steps = (progress?.steps ?? []).map((step, index, all) => ({
      ...step,
      ...STEP_LOOK[step.state],
      hint: this.word('step', step.state),
      last: index === all.length - 1,
    }));
    // What is asked, of whom: "Waits for approval: a Reviewer is asked to approve".
    let standing = progress?.statusText ?? '';
    if (progress && !progress.ended && progress.asked) {
      standing = progress.askedOf
        ? this.text(
            'reqStandingAsked',
            progress.statusText,
            progress.asked,
            this.word('ecfRole', progress.askedOf),
          )
        : this.text('reqStandingAsks', progress.statusText, progress.asked);
    }
    const result = page.review?.result;
    const review = result
      ? {
          verdictText: this.word('verdict', result.verdict),
          verdictLook: VERDICT_LOOK[result.verdict ?? '']?.look ?? 'None',
          verdictIcon: VERDICT_LOOK[result.verdict ?? '']?.icon ?? '',
          summary: result.summary ?? '',
          by: this.text('reqReviewBy', this.when(page.review?.at)),
          questions: result.questions ?? [],
          findings: (result.findings ?? []).map((finding) => ({
            title: finding.title ?? '',
            detail: finding.detail ?? '',
            weight: this.word('weight', finding.severity),
            look: FINDING_LOOK[finding.severity ?? ''] ?? 'None',
          })),
          approachText: this.word('approach', result.approach?.kind),
          approachWhy: result.approach?.reasons ?? '',
          toConfirm: result.approach?.toConfirm ?? [],
          effortText: this.word('effort', result.feasibility?.effort),
          cleanCoreText: this.word('cleanCore', result.feasibility?.cleanCoreLevel),
          risks: result.feasibility?.risks ?? [],
          affected: result.feasibility?.affected ?? [],
          assumptions: result.assumptions ?? [],
        }
      : null;

    model.setData({
      loading: false,
      heading: `${page.requirement.displayId}`,
      requirement: page.requirement,
      asOf: this.text('reqAsOf', this.when(page.requirement.asOf)),
      progress,
      steps,
      standing,
      since: progress?.since ? this.text('reqSince', this.when(progress.since)) : '',
      review,
      features: (page.features as { id: string }[]).map((feature) => ({
        ...feature,
        hash: `/Features('${feature.id}')`,
        href: `#/Features('${feature.id}')`,
      })),
      runs: page.runs.map((run) => ({
        ...run,
        started: this.when(run.startedAt),
        hash: `/Runs(${run.id})`,
        href: `#/Runs(${run.id})`,
      })),
      canStart: page.canStart,
    });
  }
}
