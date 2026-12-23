import type ResourceBundle from 'sap/base/i18n/ResourceBundle';
import PageController from 'sap/fe/core/PageController';
import Button from 'sap/m/Button';
import Column from 'sap/m/Column';
import ColumnListItem from 'sap/m/ColumnListItem';
import Dialog from 'sap/m/Dialog';
import HBox from 'sap/m/HBox';
import Input from 'sap/m/Input';
import Label from 'sap/m/Label';
import MessageBox from 'sap/m/MessageBox';
import MessageToast from 'sap/m/MessageToast';
import MultiComboBox from 'sap/m/MultiComboBox';
import ObjectStatus from 'sap/m/ObjectStatus';
import Select from 'sap/m/Select';
import Table from 'sap/m/Table';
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
import plain from '../plain';
import session from '../session';

const RUN = '/odata/v4/run/';
const ADMIN = '/odata/v4/admin/';
const TEMPLATE = '/odata/v4/template/';
const ROLES = [
  'Viewer',
  'RequirementEngineer',
  'Developer',
  'Reviewer',
  'ProcessAdmin',
  'SystemAdmin',
  'Auditor',
];

interface Project {
  ID: string;
  name: string;
  repository?: string | null;
  branch?: string | null;
  sapSystem?: string | null;
  sandboxSystem?: string | null;
  teamReadAt?: string | null;
  teamProblem?: string | null;
}
/** One person and one project, as the backend says who reaches it. */
interface AccessRow {
  person: string;
  team: boolean;
  decided: 'granted' | 'refused' | null;
  decidedBy: string | null;
  decidedAt: string | null;
  reaches: boolean;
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
    /** Why the interface refuses the key now, or nothing. */
    problem?: string | null;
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
interface QueueMessage {
  task: string | null;
  timestamp: string;
  attempts: number;
  status: string | null;
  lastError: string | null;
}
/** The scheduled tasks of ECF, by the name the queue keeps them under, with the text for each. */
const TASKS: Record<string, string> = {
  'ecf-cloud-alm-reading': 'taskCloudAlm',
  'ecf-pull-request-reading': 'taskPullRequests',
  'ecf-runner-job-reading': 'taskJobs',
  'ecf-run-sweep': 'taskSweep',
  'ecf-audit-verification': 'taskAudit',
};
/** After so many attempts the queue parks a message, and how late a task is called overdue. */
const PARKED_AT = 10;
const OVERDUE_MS = 2 * 60_000;

/** A row of the table of projects, with what the page shows of it. */
interface ProjectRow extends Project {
  templates: Activation[];
}

/**
 * The page of the system admin and the process admin (requirements UI-15 and, of UI-14, the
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

  /** The name of a role as people read it, or the name itself where the UI has no word. */
  private roleName(role: string): string {
    const key = `ecfRole.${role}`;
    const found = this.text(key);
    return found === key ? role : found;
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
    const answer = await session.request(`${service}${path}`, {
      headers: { accept: 'application/json' },
    });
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
      const isAdmin = me.roles?.includes('SystemAdmin') === true;
      const isOwner = me.roles?.includes('ProcessAdmin') === true;
      if (!isAdmin && !isOwner) {
        model.setData({ allowed: false, state: this.text('adminNotAllowed') });
        return;
      }
      const [projects, cursors, accounts, installed, activations, queue] = await Promise.all([
        isAdmin
          ? this.list<Project & { active: boolean }>(ADMIN, 'Projects?$orderby=name').then((all) =>
              all.filter((project) => project.active),
            )
          : // A process admin manages the templates of every project, also of those whose
            // content they do not see.
            this.list<Project>(TEMPLATE, 'Projects?$orderby=name'),
        isAdmin ? this.list<Cursor>(ADMIN, 'ReadingStatus') : [],
        isAdmin ? this.list<Account>(ADMIN, 'GitAccounts?$orderby=login') : [],
        isAdmin
          ? this.read<{ value: string }>(ADMIN, 'installation()').then(
              (answer) => JSON.parse(answer.value) as Installation,
            )
          : null,
        isOwner ? this.list<Activation>(TEMPLATE, 'Activations?$filter=active eq true') : [],
        isAdmin ? this.list<QueueMessage>(ADMIN, 'QueueMessages?$orderby=timestamp') : [],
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
          roles: account.roles
            .split(',')
            .map((role) => this.roleName(role.trim()))
            .join(', '),
          mappedText: this.text('adminMappedBy', this.when(account.mappedAt), account.mappedBy),
        })),
        agentsStopped: installed?.agentsStopped === true,
        connections: installed ? this.connections(installed) : [],
        queue: queue.map((message) => this.queueRow(message)),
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
      accessText: project.teamProblem
        ? this.text('adminTeamFailed', project.teamProblem)
        : project.teamReadAt
          ? this.text('adminTeamReadAt', this.when(project.teamReadAt))
          : this.text('adminTeamNotRead'),
      accessState: project.teamProblem ? 'Error' : project.teamReadAt ? 'None' : 'Warning',
    };
  }

  private queueRow(message: QueueMessage) {
    const due = new Date(message.timestamp).getTime();
    const [stateText, state] =
      message.attempts >= PARKED_AT
        ? [this.text('adminQueueParked', String(message.attempts)), 'Error']
        : message.status === 'processing'
          ? [this.text('adminQueueRunning'), 'Information']
          : message.attempts > 0
            ? [this.text('adminQueueRetried', String(message.attempts)), 'Warning']
            : due < Date.now() - OVERDUE_MS
              ? [this.text('adminQueueOverdue'), 'Warning']
              : [this.text('adminQueuePlanned'), 'None'];
    const known = message.task === null ? undefined : TASKS[message.task];
    return {
      what: known ? this.text(known) : (message.task ?? this.text('adminQueueStep')),
      dueText: this.when(message.timestamp),
      stateText,
      state,
      lastError: message.lastError ?? '',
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
      // A key that is configured and refused is as good as none: the row says so, and why.
      row(
        this.text('adminModel'),
        model.connected && !model.problem,
        model.problem
          ? this.text('adminModelRefused', model.problem)
          : model.connected
            ? [model.product, model.model, model.endpoint].filter((part) => part).join(', ')
            : this.text('adminModelMissing'),
        false,
        model.problem ? ['adminConnected', 'adminNotUsable'] : undefined,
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
      // The title is a fixed text. UI5 reads the title of a dialog as a binding once more
      // inside, also when it was escaped: what comes from data is shown in the content.
      title,
      contentWidth: '28rem',
      content: [new VBox({ items: content }).addStyleClass('sapUiSmallMargin')],
      beginButton: new Button({
        text: plain(confirm),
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

  /** The project a dialog is about, as its first line: set as text, whatever it contains. */
  private about(name: string): Control {
    return new Text().setText(name).addStyleClass('ecfAdminSubject');
  }

  private field(label: string, control: Control): Control[] {
    return [
      new Label({ text: plain(label), labelFor: control }).addStyleClass('sapUiTinyMarginTop'),
      control,
    ];
  }

  /** Asks before something that people will notice, and does it on a yes. */
  private confirm(question: string, action: string, done: () => Promise<Response>): void {
    // The question is shown as text. A button is created from the action, as a setting.
    const button = plain(action);
    MessageBox.confirm(question, {
      actions: [button, MessageBox.Action.CANCEL],
      emphasizedAction: button,
      onClose: async (chosen: string | null) => {
        if (chosen !== button) return;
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
    const repository = new Input({
      value: plain(project.repository ?? ''),
      placeholder: 'owner/name',
    });
    const branch = new Input({
      value: plain(project.branch ?? ''),
      placeholder: this.text('adminDefaultBranch'),
    });
    this.ask(
      this.text('adminRepository'),
      this.text('adminConnect'),
      [
        this.about(project.name),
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
        selectedKey: plain(selected ?? ''),
        items: [
          new Item({ key: '', text: this.text('adminNone') }),
          ...this.systems.map((name) => new Item({ key: plain(name), text: plain(name) })),
        ],
      });
    const development = choice(project.sapSystem);
    const sandbox = choice(project.sandboxSystem);
    this.ask(
      this.text('adminSystems'),
      this.text('save'),
      [
        this.about(project.name),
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
      items: available.map((name) => new Item({ key: plain(name), text: plain(name) })),
    });
    const result = new Text({ text: '' }).addStyleClass('ecfAdminCheck');
    const active = project.templates.map(
      (each) =>
        new Button({
          text: plain(this.text('adminDeactivate', each.template)),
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
      this.text('adminTemplate'),
      this.text('adminActivate'),
      [
        this.about(project.name),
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

  /**
   * Who reaches a project (NFR-01, D30): the people of its team in Cloud ALM and those the
   * system admin decided about, with what to grant, refuse and take back.
   */
  onAccess(event: Event): void {
    const project = this.rowOf(event);
    const at = `Projects('${project.ID}')/`;
    const model = new JSONModel({ rows: [] });
    const show = (rows: AccessRow[]) =>
      model.setProperty(
        '/rows',
        rows.map((row) => ({
          ...row,
          fromText: [
            row.team ? this.text('adminAccessTeam') : '',
            row.decided === 'granted'
              ? this.text('adminAccessGranted', row.decidedBy ?? '', this.when(row.decidedAt))
              : row.decided === 'refused'
                ? this.text('adminAccessRefused', row.decidedBy ?? '', this.when(row.decidedAt))
                : '',
          ]
            .filter((part) => part !== '')
            .join('; '),
          reachesText: this.text(row.reaches ? 'adminAccessYes' : 'adminAccessNo'),
          reachesState: row.reaches ? 'Success' : 'Error',
          // Somebody of the team can be refused; a decision can be taken back.
          canRefuse: row.decided === null,
          canLeave: row.decided !== null,
        })),
      );
    const personOf = (pressed: Event) => {
      const row = (pressed.getSource() as Control).getBindingContext('access')?.getObject();
      return (row as AccessRow | undefined)?.person ?? '';
    };
    /** Does something at the backend and shows who reaches the project after it. */
    const act = async (path: string, body: object = {}): Promise<boolean> => {
      dialog.setBusy(true);
      try {
        const answer = await call.post(ADMIN, `${at}${path}`, body);
        if (!answer.ok) {
          MessageBox.error((await call.problemOf(answer)) ?? this.text('adminRefused'));
          return false;
        }
        show(await this.list<AccessRow>(ADMIN, `${at}access()`));
        return true;
      } catch {
        MessageBox.error(this.text('adminRefused'));
        return false;
      } finally {
        dialog.setBusy(false);
      }
    };
    const person = new Input({ placeholder: plain(this.text('adminAccessNew')), width: '100%' });
    const table = new Table({
      fixedLayout: false,
      noDataText: plain(this.text('adminAccessNobody')),
      columns: [
        new Column({ header: new Text({ text: plain(this.text('adminAccessPerson')) }) }),
        new Column({ header: new Text({ text: plain(this.text('adminAccessFrom')) }) }),
        new Column({ header: new Text({ text: plain(this.text('adminAccessReaches')) }) }),
        new Column({ hAlign: 'End' }),
      ],
      items: {
        path: 'access>/rows',
        template: new ColumnListItem({
          vAlign: 'Middle',
          cells: [
            new Text({ text: '{access>person}' }),
            new Text({ text: '{access>fromText}' }),
            new ObjectStatus({ text: '{access>reachesText}', state: '{access>reachesState}' }),
            new HBox({
              justifyContent: 'End',
              items: [
                new Button({
                  text: plain(this.text('adminAccessRefuse')),
                  type: 'Transparent',
                  visible: '{access>canRefuse}',
                  press: (pressed: Event) =>
                    void act('refuseAccess', { person: personOf(pressed) }),
                }),
                new Button({
                  text: plain(this.text('adminAccessLeave')),
                  tooltip: plain(this.text('adminAccessLeaveTip')),
                  type: 'Transparent',
                  visible: '{access>canLeave}',
                  press: (pressed: Event) =>
                    void act('leaveAccessToTeam', { person: personOf(pressed) }),
                }),
              ],
            }),
          ],
        }),
      },
    });
    const dialog = new Dialog({
      title: this.text('adminAccess'),
      contentWidth: '44rem',
      content: [
        new VBox({
          items: [
            this.about(project.name),
            new Text({ text: plain(this.text('adminAccessHelp')) }).addStyleClass(
              'sapUiTinyMarginBottom',
            ),
            table,
            new HBox({
              alignItems: 'Center',
              items: [
                person,
                new Button({
                  text: plain(this.text('adminAccessGrant')),
                  press: async () => {
                    if (await act('grantAccess', { person: person.getValue().trim() })) {
                      person.setValue('');
                    }
                  },
                }).addStyleClass('sapUiTinyMarginBegin'),
              ],
            }).addStyleClass('sapUiSmallMarginTop'),
          ],
        }).addStyleClass('sapUiSmallMargin'),
      ],
      buttons: [
        new Button({
          text: plain(this.text('adminAccessReadTeam')),
          press: () => void act('readTeam'),
        }),
        new Button({ text: this.text('close'), press: () => dialog.close() }),
      ],
      afterClose: () => {
        dialog.destroy();
        void this.load();
      },
    });
    dialog.setModel(model, 'access');
    this.getView()?.addDependent(dialog);
    dialog.open();
    void this.list<AccessRow>(ADMIN, `${at}access()`).then(show, () =>
      MessageBox.error(this.text('adminRefused')),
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
      selectedKeys: ['Reviewer'],
      items: ROLES.map((role) => new Item({ key: role, text: plain(this.roleName(role)) })),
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
