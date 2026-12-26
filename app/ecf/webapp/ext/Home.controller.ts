import type ResourceBundle from 'sap/base/i18n/ResourceBundle';
import PageController from 'sap/fe/core/PageController';
import type FlexBox from 'sap/m/FlexBox';
import EventBus from 'sap/ui/core/EventBus';
import JSONModel from 'sap/ui/model/json/JSONModel';
import type ResourceModel from 'sap/ui/model/resource/ResourceModel';
import call from '../call';
import idle from '../idle';
import nav from '../nav';
import person from '../person';
import scope from '../scope';

const SERVICE = '/odata/v4/run/';
const ADMIN = '/odata/v4/admin/';
/** The setting of the installation that says whether a system admin stopped all agents. */
const AGENTS_STOPPED = 'agents.stopped';
/** How often the numbers are read again while the person looks at the home page. */
const EVERY_MS = 30_000;

interface Overview {
  forMe: number;
  waiting: number;
  active: number;
  failed: number;
  requirements: number;
  requirementsInWork: number;
  features: number;
  featuresInWork: number;
  pullRequests: number;
  pullRequestsOpen: number;
}

const atHome = () => /^#?\/?(\?.*)?$/.test(window.location.hash);

/**
 * The home page (requirements UI-03, D58): a welcome with what waits for the person, and a tile of
 * UI5 per area, with the number that says whether there is something to do. The numbers follow the project the frame of the page is set to.
 *
 * @namespace ecf.ui.ext
 */
export default class HomeController extends PageController {
  private text(key: string, ...values: string[]): string {
    const texts = (
      this.getAppComponent().getModel('i18n') as ResourceModel
    ).getResourceBundle() as ResourceBundle;
    return texts.getText(key, values) ?? key;
  }

  onInit(): void {
    super.onInit();
    this.getView()?.setModel(
      new JSONModel({
        forMe: 0,
        active: 0,
        failed: 0,
        requirementsInWork: 0,
        featuresInWork: 0,
        pullRequestsOpen: 0,
        summary: '',
        workFooter: '',
        runsFooter: '',
        requirementsFooter: '',
        featuresFooter: '',
        pullsFooter: '',
        admin: false,
        adminFooter: '',
        auditor: false,
        // The tiles with numbers say that they load until the numbers are there.
        tiles: 'Loading',
      }),
      'home',
    );
    void this.loadRoles().then(() => this.load());
    window.addEventListener('hashchange', this.onAddress);
    EventBus.getInstance().subscribe('ecf', 'scope', this.onScope, this);
    // Only while the person is at the page: a page left open asks nothing.
    this.timer = window.setInterval(() => {
      if (atHome() && idle.attended()) void this.load();
    }, EVERY_MS);
  }

  private timer: number | undefined;
  /** Whether the person is a system admin: who can see and lift the stop of all agents. */
  private systemAdmin = false;

  /** The page stays alive when the person leaves it: each visit reads the numbers again. */
  private readonly onAddress = (): void => {
    if (atHome()) void this.load();
  };

  private onScope(): void {
    void this.load();
  }

  onExit(): void {
    window.removeEventListener('hashchange', this.onAddress);
    EventBus.getInstance().unsubscribe('ecf', 'scope', this.onScope, this);
    window.clearInterval(this.timer);
  }

  /** The tile of the administration is for those who can do something there. */
  private async loadRoles(): Promise<void> {
    const model = this.getView()?.getModel('home') as JSONModel | undefined;
    // Without the roles the tile stays away; the address of the page still works.
    const roles = await person.roles();
    this.systemAdmin = roles.includes('SystemAdmin');
    model?.setProperty('/admin', this.systemAdmin || roles.includes('ProcessAdmin'));
    model?.setProperty('/auditor', roles.includes('Auditor'));
  }

  /** Whether all agents are stopped, for the tile of who can allow them again. */
  private async agentsStopped(): Promise<boolean> {
    if (!this.systemAdmin) return false;
    try {
      const settings = await call.read<{ value: { value: string }[] }>(
        `${ADMIN}Settings?$filter=name eq '${AGENTS_STOPPED}'&$select=name,value`,
      );
      return settings.value[0]?.value === 'true';
    } catch {
      // Not said on the tile then; the page of the administration says it.
      return false;
    }
  }

  /** One line under the welcome: what waits for the person, and what has failed. */
  private summary(numbers: Overview): string {
    const many = (count: number, one: string, more: string) =>
      count === 1 ? this.text(one) : this.text(more, String(count));
    const parts = [
      numbers.forMe > 0
        ? many(numbers.forMe, 'homeForMeOne', 'homeForMeMany')
        : this.text('homeNothing'),
    ];
    if (numbers.failed > 0) parts.push(many(numbers.failed, 'homeFailedOne', 'homeFailedMany'));
    return parts.join(' ');
  }

  /**
   * UI5's tile writes the name a screen reader reads when the tile is drawn, and a number that
   * comes later changes only what is seen: the tiles are drawn again, so that both say the same.
   */
  private renderTiles(): void {
    for (const tile of (this.byId('tiles') as FlexBox | undefined)?.getItems() ?? []) {
      tile.invalidate();
    }
  }

  private async load(): Promise<void> {
    const model = this.getView()?.getModel('home') as JSONModel | undefined;
    if (!model) return;
    try {
      const [numbers, stopped] = await Promise.all([
        call.read<Overview>(`${SERVICE}overview()`, scope.fetchHeaders()),
        this.agentsStopped(),
      ]);
      model.setData({
        // What does not come with the numbers stays as it is.
        ...(model.getData() as object),
        ...numbers,
        tiles: 'Loaded',
        adminFooter: stopped ? this.text('tileAdminStopped') : '',
        summary: this.summary(numbers),
        workFooter: this.text('tileWorkFooter', String(numbers.waiting)),
        runsFooter: numbers.failed > 0 ? this.text('tileRunsFailed', String(numbers.failed)) : '',
        requirementsFooter: this.text('tileRequirementsFooter', String(numbers.requirements)),
        featuresFooter: this.text('tileRequirementsFooter', String(numbers.features)),
        pullsFooter: this.text('tileRequirementsFooter', String(numbers.pullRequests)),
      });
      this.renderTiles();
    } catch (error) {
      // Numbers that were read stay as they were: the lists behind the tiles say what is
      // there. Without any, the tiles say that they could not be loaded, not "0".
      if (model.getProperty('/tiles') === 'Loaded') return;
      model.setProperty('/tiles', 'Failed');
      model.setProperty(
        '/summary',
        call.problemText(error, (key) => this.text(key)),
      );
    }
  }

  onWork(): void {
    nav.to('/Work');
  }

  onRuns(): void {
    nav.to('/Runs');
  }

  onRequirements(): void {
    nav.to('/Requirements');
  }

  onFeatures(): void {
    nav.to('/Features');
  }

  onPullRequests(): void {
    nav.to('/PullRequests');
  }

  onAdmin(): void {
    nav.to('/Administration');
  }

  onAudit(): void {
    nav.to('/Audit');
  }
}
