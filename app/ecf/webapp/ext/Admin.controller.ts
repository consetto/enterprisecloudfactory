import type ResourceBundle from 'sap/base/i18n/ResourceBundle';
import PageController from 'sap/fe/core/PageController';
import Button from 'sap/m/Button';
import Dialog from 'sap/m/Dialog';
import Input from 'sap/m/Input';
import Label from 'sap/m/Label';
import MessageBox from 'sap/m/MessageBox';
import MessageToast from 'sap/m/MessageToast';
import MultiComboBox from 'sap/m/MultiComboBox';
import Select from 'sap/m/Select';
import Text from 'sap/m/Text';
import VBox from 'sap/m/VBox';
import type Event from 'sap/ui/base/Event';
import type Control from 'sap/ui/core/Control';
import DateFormat from 'sap/ui/core/format/DateFormat';
import Item from 'sap/ui/core/Item';
import JSONModel from 'sap/ui/model/json/JSONModel';
import type ResourceModel from 'sap/ui/model/resource/ResourceModel';
import call from '../call';
import nav from '../nav';

const RUN = '/odata/v4/run/';
const ADMIN = '/odata/v4/admin/';
const TEMPLATE = '/odata/v4/template/';
const ROLES = ['Viewer', 'Contributor', 'Approver', 'ProcessOwner', 'Administrator', 'Auditor'];

interface Project {
  ID: string;
  name: string;
  repository?: string | null;
  branch?: string | null;
  sapSystem?: string | null;
  sandboxSystem?: string | null;
}
interface Cursor {
  project_ID: string;
  lastSuccessAt: string | null;
  consecutiveFailures: number;
  lastError: string | null;
}
interface Activation {
  ID: string;
  project_ID: string;
  template: string;
  object: string;
  note: string | null;
}
interface Account {
  accountId: string;
  login: string;
  person: string;
  roles: string;
  mappedAt: string;
  mappedBy: string;
}
interface Installation {
  cloudAlm: { connected: boolean; writes: boolean };
  git: { connected: boolean; provider: string | null; deliveries: boolean };
  model: {
    connected: boolean;
    product: string | null;
    model: string | null;
    endpoint: string | null;
  };
  systems: { name: string; reads: boolean; deploysAs: string | null }[];
  address: string | null;
  agentsStopped: boolean;
}
interface Repository {
  repository: string;
  branch: string;
  protectionKnown: boolean;
  protectionNote: string | null;
  pullRequestRequired: boolean;
  approvals: number;
}
interface Check {
  valid: boolean;
  problems: { line: number | null; path: string | null; message: string }[];
  notices: string[];
}
/** A row of the table of projects, with what the page shows of it. */
interface ProjectRow extends Project {
  templates: Activation[];
}

/**
 * The page of the administrator and the process owner (requirements UI-15 and, of UI-14, the
 * activation; AI-11, GOV-11): the projects ECF works in with their repository, systems and process template, the
 * accounts of the git provider whose approval counts, the switch that stops all agents, and what
 * the installation is connected to. Everything here is an action of a service that checks the
 * role itself; the page only hides what a person may not do.
 *
 * @namespace ecf.ui.ext
 */
export default class AdminController extends PageController {
  private systems: string[] = [];

  private text(key: string, ...values: string[]): string {
    const texts = (
      this.getAppComponent().getModel('i18n') as ResourceModel
    ).getResourceBundle() as ResourceBundle;
    return texts.getText(key, values) ?? key;
  }

  private model(): JSONModel {
    return this.getView()?.getModel('admin') as JSONModel;
  }

  onInit(): void {
    super.onInit();
    this.getView()?.setModel(
      new JSONModel({ allowed: false, state: '', isAdmin: false, isOwner: false }),
      'admin',
    );
    void this.load();
    // The page stays alive when the person leaves it: each visit reads again.
    window.addEventListener('hashchange', () => {
      if (/^#\/?Administration/.test(window.location.hash)) void this.load();
    });
  }

  onBack(): void {
    nav.to('');
  }

  onRefresh(): void {
    void this.load();
  }

  private async read<T>(service: string, path: string): Promise<T> {
    const answer = await fetch(`${service}${path}`, { headers: { accept: 'application/json' } });
    if (!answer.ok) throw new Error((await call.problemOf(answer)) ?? String(answer.status));
    return (await answer.json()) as T;
  }

  private async list<T>(service: string, path: string): Promise<T[]> {
    return (await this.read<{ value: T[] }>(service, path)).value;
  }

  private when(time: string | null | undefined): string {
    return time ? DateFormat.getDateTimeInstance({ style: 'medium' }).format(new Date(time)) : '';
  }

  private async load(): Promise<void> {
    const model = this.model();
    try {
      const me = await this.read<{ roles?: string[] }>(RUN, 'me()');
      const isAdmin = me.roles?.includes('Administrator') === true;
      const isOwner = me.roles?.includes('ProcessOwner') === true;
      if (!isAdmin && !isOwner) {
        model.setData({ allowed: false, state: this.text('adminNotAllowed') });
        return;
      }
      const [projects, cursors, accounts, installed, activations] = await Promise.all([
        isAdmin
          ? this.list<Project & { active: boolean }>(ADMIN, 'Projects?$orderby=name').then((all) =>
              all.filter((project) => project.active),
            )
          : this.list<Project>(RUN, 'Projects?$orderby=name'),
        isAdmin ? this.list<Cursor>(ADMIN, 'ReadingStatus') : [],
        isAdmin ? this.list<Account>(ADMIN, 'GitAccounts?$orderby=login') : [],
        isAdmin
          ? this.read<{ value: string }>(ADMIN, 'installation()').then(
              (answer) => JSON.parse(answer.value) as Installation,
            )
          : null,
        isOwner ? this.list<Activation>(TEMPLATE, 'Activations?$filter=active eq true') : [],
      ]);
      this.systems = (installed?.systems ?? []).map((system) => system.name);
      model.setData({
        allowed: true,
        state: '',
        isAdmin,
        isOwner,
        projects: projects.map((project) => this.projectRow(project, cursors, activations)),
        accounts: accounts.map((account) => ({
          ...account,
          mappedText: this.text('adminMappedBy', this.when(account.mappedAt), account.mappedBy),
        })),
        agentsStopped: installed?.agentsStopped === true,
        connections: installed ? this.connections(installed) : [],
      });
    } catch (error) {
      model.setData({
        allowed: false,
        state: this.text('adminNotRead', (error as Error).message),
      });
    }
  }

  private projectRow(project: Project, cursors: Cursor[], activations: Activation[]) {
    const mine = cursors.filter((cursor) => cursor.project_ID === project.ID);
    const failed = mine.find((cursor) => cursor.consecutiveFailures > 0);
    const last = mine
      .map((cursor) => cursor.lastSuccessAt)
      .filter((time): time is string => time !== null)
      .sort()
      .at(-1);
    const templates = activations.filter((activation) => activation.project_ID === project.ID);
    const none = this.text('adminNone');
    return {
      ...project,
      templates,
      repositoryText: project.repository
        ? this.text(
            'adminRepositoryAt',
            project.repository,
            project.branch ?? this.text('adminDefaultBranch'),
          )
        : none,
      developmentText: this.text('adminDevelopment', project.sapSystem ?? none),
      sandboxText: this.text('adminSandbox', project.sandboxSystem ?? none),
      templateText:
        templates.length === 0
          ? none
          : templates
              .map((each) => this.text('adminTemplateFor', each.template, each.object))
              .join(', '),
      templateNote: templates
        .map((each) => each.note)
        .filter((note) => note)
        .join(' '),
      readingText: failed
        ? this.text('adminReadingFailed', failed.lastError ?? '')
        : last
          ? this.text('adminReadAt', this.when(last))
          : this.text('adminNotReadYet'),
      readingState: failed ? 'Error' : last ? 'Success' : 'None',
    };
  }

  private connections(installed: Installation) {
    const row = (
      what: string,
      connected: boolean,
      detail: string,
      warning = false,
      words: [string, string] = ['adminConnected', 'adminNotConnected'],
    ) => ({
      what,
      stateText: this.text(connected ? words[0] : words[1]),
      state: !connected ? 'Error' : warning ? 'Warning' : 'Success',
      icon: connected ? 'sap-icon://connected' : 'sap-icon://disconnected',
      detail,
    });
    const { cloudAlm, git, model, systems, address } = installed;
    return [
      row(
        this.text('adminCloudAlm'),
        cloudAlm.connected,
        cloudAlm.connected
          ? this.text(cloudAlm.writes ? 'adminCloudAlmWrites' : 'adminCloudAlmReads')
          : this.text('adminCloudAlmMissing'),
        cloudAlm.connected && !cloudAlm.writes,
      ),
      row(
        this.text('adminGit'),
        git.connected,
        git.connected
          ? this.text(
              git.deliveries ? 'adminGitDeliveries' : 'adminGitIntervals',
              git.provider ?? '',
            )
          : this.text('adminGitMissing'),
      ),
      row(
        this.text('adminModel'),
        model.connected,
        model.connected
          ? [model.product, model.model, model.endpoint].filter((part) => part).join(', ')
          : this.text('adminModelMissing'),
      ),
      ...systems.map((system) =>
        row(
          this.text('adminSystem', system.name),
          true,
          system.deploysAs
            ? this.text('adminSystemDeploys', system.deploysAs)
            : this.text('adminSystemReads'),
        ),
      ),
      ...(systems.length === 0
        ? [row(this.text('adminSystem', ''), false, this.text('adminSystemMissing'))]
        : []),
      row(
        this.text('adminAddress'),
        address !== null,
        address ?? this.text('adminAddressMissing'),
        false,
        ['adminSet', 'adminNotSet'],
      ),
    ];
  }

  /** The project of the row an action was chosen in. */
  private rowOf(event: Event): ProjectRow {
    return (event.getSource() as Control).getBindingContext('admin')?.getObject() as ProjectRow;
  }

  /**
   * A dialog with fields, a button that does the thing and one that leaves it. It closes when
   * the thing was done, and stays open with the reason when it was refused.
   */
  private ask(
    title: string,
    confirm: string,
    content: Control[],
    done: () => Promise<Response | undefined>,
    after?: (answer: Response) => Promise<void>,
  ): Dialog {
    const dialog = new Dialog({
      title,
      contentWidth: '28rem',
      content: [new VBox({ items: content }).addStyleClass('sapUiSmallMargin')],
      beginButton: new Button({
        text: confirm,
        type: 'Emphasized',
        press: async () => {
          dialog.setBusy(true);
          try {
            const answer = await done();
            if (answer && !answer.ok) {
              MessageBox.error((await call.problemOf(answer)) ?? this.text('adminRefused'));
              return;
            }
            if (answer) await after?.(answer);
            dialog.close();
            await this.load();
          } catch {
            MessageBox.error(this.text('adminRefused'));
          } finally {
            dialog.setBusy(false);
          }
        },
      }),
      endButton: new Button({ text: this.text('cancel'), press: () => dialog.close() }),
      afterClose: () => dialog.destroy(),
    });
    this.getView()?.addDependent(dialog);
    dialog.open();
    return dialog;
  }

  private field(label: string, control: Control): Control[] {
    return [
      new Label({ text: label, labelFor: control }).addStyleClass('sapUiTinyMarginTop'),
      control,
    ];
  }

  /** Asks before something that people will notice, and does it on a yes. */
  private confirm(question: string, action: string, done: () => Promise<Response>): void {
    MessageBox.confirm(question, {
      actions: [action, MessageBox.Action.CANCEL],
      emphasizedAction: action,
      onClose: async (chosen: string | null) => {
        if (chosen !== action) return;
        try {
          const answer = await done();
          if (!answer.ok) {
            MessageBox.error((await call.problemOf(answer)) ?? this.text('adminRefused'));
            return;
          }
          await this.load();
        } catch {
          MessageBox.error(this.text('adminRefused'));
        }
      },
    });
  }

  onConnectProject(): void {
    const id = new Input({ placeholder: '00000000-0000-0000-0000-000000000000' });
    this.ask(
      this.text('adminConnectProject'),
      this.text('adminConnect'),
      [
        new Text({ text: this.text('adminConnectProjectHelp') }),
        ...this.field(this.text('adminProjectId'), id),
      ],
      () => call.post(ADMIN, 'connectProject', { projectId: id.getValue().trim() }),
    );
  }

  onRepository(event: Event): void {
    const project = this.rowOf(event);
    const repository = new Input({ value: project.repository ?? '', placeholder: 'owner/name' });
    const branch = new Input({
      value: project.branch ?? '',
      placeholder: this.text('adminDefaultBranch'),
    });
    this.ask(
      this.text('adminRepositoryOf', project.name),
      this.text('adminConnect'),
      [
        new Text({ text: this.text('adminRepositoryHelp') }),
        ...this.field(this.text('adminRepository'), repository),
        ...this.field(this.text('adminBranch'), branch),
      ],
      () =>
        call.post(ADMIN, `Projects('${project.ID}')/connectRepository`, {
          repository: repository.getValue().trim(),
          branch: branch.getValue().trim() === '' ? null : branch.getValue().trim(),
        }),
      async (answer) => {
        // How the branch is protected decides whether a template with pull requests can be used.
        const found = (await answer.json()) as Repository;
        if (!found.repository) return;
        MessageBox.information(
          !found.protectionKnown
            ? this.text('adminProtectionUnknown', found.branch, found.protectionNote ?? '')
            : found.pullRequestRequired
              ? this.text('adminProtected', found.branch, String(found.approvals))
              : this.text('adminNotProtected', found.branch),
        );
      },
    );
  }

  onSystems(event: Event): void {
    const project = this.rowOf(event);
    const choice = (selected: string | null | undefined) =>
      new Select({
        width: '100%',
        selectedKey: selected ?? '',
        items: [
          new Item({ key: '', text: this.text('adminNone') }),
          ...this.systems.map((name) => new Item({ key: name, text: name })),
        ],
      });
    const development = choice(project.sapSystem);
    const sandbox = choice(project.sandboxSystem);
    this.ask(
      this.text('adminSystemsOf', project.name),
      this.text('save'),
      [
        new Text({ text: this.text('adminSystemsHelp') }),
        ...this.field(this.text('adminDevelopmentSystem'), development),
        ...this.field(this.text('adminSandboxSystem'), sandbox),
      ],
      async () => {
        const name = (role: string, select: Select) =>
          call.post(ADMIN, `Projects('${project.ID}')/nameSapSystem`, {
            system: select.getSelectedKey(),
            role,
          });
        const first = await name('development', development);
        return first.ok ? name('sandbox', sandbox) : first;
      },
    );
  }

  async onTemplate(event: Event): Promise<void> {
    const project = this.rowOf(event);
    let available: string[];
    try {
      available = await this.list<string>(TEMPLATE, `available(project='${project.ID}')`);
    } catch (error) {
      MessageBox.error((error as Error).message);
      return;
    }
    const template = new Select({
      width: '100%',
      items: available.map((name) => new Item({ key: name, text: name })),
    });
    const result = new Text({ text: '' }).addStyleClass('ecfAdminCheck');
    const active = project.templates.map(
      (each) =>
        new Button({
          text: this.text('adminDeactivate', each.template),
          type: 'Transparent',
          icon: 'sap-icon://decline',
          press: () => {
            dialog.close();
            this.confirm(
              this.text('adminDeactivateQuestion', each.template, project.name),
              this.text('adminDeactivate', each.template),
              () => call.post(TEMPLATE, `Activations(${each.ID})/deactivate`),
            );
          },
        }),
    );
    const check = new Button({
      text: this.text('adminCheck'),
      press: async () => {
        const answer = await call.post(TEMPLATE, 'check', {
          template: template.getSelectedKey(),
          project: project.ID,
        });
        if (!answer.ok) {
          result.setText((await call.problemOf(answer)) ?? this.text('adminRefused'));
          return;
        }
        const found = (await answer.json()) as Check;
        result.setText(
          [
            this.text(found.valid ? 'adminCheckValid' : 'adminCheckInvalid'),
            ...found.problems.map((problem) =>
              problem.line
                ? this.text('adminProblemAt', String(problem.line), problem.message)
                : problem.message,
            ),
            ...found.notices,
          ].join('\n'),
        );
      },
    });
    const dialog = this.ask(
      this.text('adminTemplateOf', project.name),
      this.text('adminActivate'),
      [
        new Text({ text: this.text('adminTemplateHelp') }),
        ...active,
        ...this.field(this.text('adminTemplate'), template),
        check.addStyleClass('sapUiTinyMarginTop'),
        result,
      ],
      () =>
        call.post(TEMPLATE, 'activate', {
          project: project.ID,
          template: template.getSelectedKey(),
        }),
      async () => {
        MessageToast.show(this.text('adminActivated', template.getSelectedKey()));
      },
    );
  }

  onDisconnect(event: Event): void {
    const project = this.rowOf(event);
    this.confirm(
      this.text('adminDisconnectQuestion', project.name),
      this.text('adminDisconnect'),
      () => call.post(ADMIN, `Projects('${project.ID}')/disconnect`),
    );
  }

  onAddAccount(): void {
    const login = new Input({});
    const number = new Input({ type: 'Number' });
    const person = new Input({});
    const roles = new MultiComboBox({
      width: '100%',
      selectedKeys: ['Approver'],
      items: ROLES.map((role) => new Item({ key: role, text: role })),
    });
    this.ask(
      this.text('adminAddAccount'),
      this.text('save'),
      [
        new Text({ text: this.text('adminAccountHelp') }),
        ...this.field(this.text('adminLogin'), login),
        ...this.field(this.text('adminAccountNumber'), number),
        ...this.field(this.text('adminPerson'), person),
        ...this.field(this.text('adminRoles'), roles),
      ],
      () =>
        call.post(ADMIN, 'mapGitAccount', {
          accountId: number.getValue().trim(),
          login: login.getValue().trim(),
          person: person.getValue().trim(),
          roles: roles.getSelectedKeys(),
        }),
    );
  }

  onRemoveAccount(event: Event): void {
    const account = (event.getSource() as Control)
      .getBindingContext('admin')
      ?.getObject() as Account;
    this.confirm(
      this.text('adminRemoveAccountQuestion', account.login),
      this.text('adminRemoveAccount'),
      () => call.post(ADMIN, 'unmapGitAccount', { accountId: account.accountId }),
    );
  }

  onStopAgents(): void {
    this.confirm(this.text('adminStopAgentsQuestion'), this.text('adminStopAgents'), () =>
      call.post(ADMIN, 'stopAgents'),
    );
  }

  onAllowAgents(): void {
    this.confirm(this.text('adminAllowAgentsQuestion'), this.text('adminAllowAgents'), () =>
      call.post(ADMIN, 'allowAgents'),
    );
  }
}
