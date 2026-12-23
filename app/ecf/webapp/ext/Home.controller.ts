import type ResourceBundle from 'sap/base/i18n/ResourceBundle';
import PageController from 'sap/fe/core/PageController';
import type FlexBox from 'sap/m/FlexBox';
import EventBus from 'sap/ui/core/EventBus';
import JSONModel from 'sap/ui/model/json/JSONModel';
import type ResourceModel from 'sap/ui/model/resource/ResourceModel';
import nav from '../nav';
import scope from '../scope';
import session from '../session';

const SERVICE = '/odata/v4/run/';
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
      }),
      'home',
    );
    void this.load();
    void this.loadRoles();
    // The page stays alive when the person leaves it: each visit reads the numbers again.
    window.addEventListener('hashchange', () => {
      if (atHome()) void this.load();
    });
    EventBus.getInstance().subscribe('ecf', 'scope', () => void this.load());
    window.setInterval(() => {
      if (atHome() && !document.hidden) void this.load();
    }, EVERY_MS);
  }

  /** The tile of the administration is for those who can do something there. */
  private async loadRoles(): Promise<void> {
    const model = this.getView()?.getModel('home') as JSONModel | undefined;
    try {
      const answer = await session.request(`${SERVICE}me()`, {
        headers: { accept: 'application/json' },
      });
      if (!answer.ok) return;
      const roles = ((await answer.json()) as { roles?: string[] }).roles ?? [];
      model?.setProperty('/admin', roles.includes('SystemAdmin') || roles.includes('ProcessAdmin'));
      model?.setProperty('/auditor', roles.includes('Auditor'));
    } catch {
      // Without the roles the tile stays away; the address of the page still works.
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
      const answer = await session.request(`${SERVICE}overview()`, {
        headers: scope.fetchHeaders(),
      });
      if (!answer.ok) return;
      const numbers = (await answer.json()) as Overview;
      model.setData({
        // What does not come with the numbers stays as it is.
        ...(model.getData() as object),
        ...numbers,
        summary: this.summary(numbers),
        workFooter: this.text('tileWorkFooter', String(numbers.waiting)),
        runsFooter: numbers.failed > 0 ? this.text('tileRunsFailed', String(numbers.failed)) : '',
        requirementsFooter: this.text('tileRequirementsFooter', String(numbers.requirements)),
        featuresFooter: this.text('tileRequirementsFooter', String(numbers.features)),
        pullsFooter: this.text('tileRequirementsFooter', String(numbers.pullRequests)),
      });
      this.renderTiles();
    } catch {
      // The numbers stay as they were: the lists behind the tiles say what is there.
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
