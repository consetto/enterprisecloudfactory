import type ResourceBundle from 'sap/base/i18n/ResourceBundle';
import PageController from 'sap/fe/core/PageController';
import Button from 'sap/m/Button';
import Column from 'sap/m/Column';
import ColumnListItem from 'sap/m/ColumnListItem';
import ComboBox from 'sap/m/ComboBox';
import Dialog from 'sap/m/Dialog';
import HBox from 'sap/m/HBox';
import Input from 'sap/m/Input';
import type InputBase from 'sap/m/InputBase';
import Label from 'sap/m/Label';
import MessageBox from 'sap/m/MessageBox';
import MessageStrip from 'sap/m/MessageStrip';
import MessageToast from 'sap/m/MessageToast';
import MultiComboBox from 'sap/m/MultiComboBox';
import ObjectStatus from 'sap/m/ObjectStatus';
import type Page from 'sap/m/Page';
import Select from 'sap/m/Select';
import Table from 'sap/m/Table';
import Text from 'sap/m/Text';
import VBox from 'sap/m/VBox';
import type Event from 'sap/ui/base/Event';
import type Control from 'sap/ui/core/Control';
import DateFormat from 'sap/ui/core/format/DateFormat';
import InvisibleText from 'sap/ui/core/InvisibleText';
import Item from 'sap/ui/core/Item';
import ListItem from 'sap/ui/core/ListItem';
import JSONModel from 'sap/ui/model/json/JSONModel';
import type ResourceModel from 'sap/ui/model/resource/ResourceModel';
import arrival from '../arrival';
import call, { CallError } from '../call';
import nav from '../nav';
import person from '../person';
import plain from '../plain';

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
  lastAttemptAt: string | null;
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
  /** Keys that are refused, or that end soon. */
  keys: { name: string; label: string; kind: 'refused' | 'ends'; text: string }[];
}
interface Repository {
  repository: string;
  branch: string;
  protectionKnown: boolean;
  protectionNote: string | null;
  pullRequestRequired: boolean;
  approvals: number;
}
/** A project of Cloud ALM a system admin can connect. */
interface CloudAlmProject {
  id: string;
  name: string;
  connected: boolean;
}
/** The repositories and the branches a system admin chooses from. */
interface RepositoryChoice {
  repositories: { name: string; defaultBranch: string; private: boolean }[];
  complete: boolean;
}
interface BranchChoice {
  branches: { name: string; protected: boolean }[];
  complete: boolean;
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
  'ecf-key-check': 'taskKeys',
};
/** After so many attempts the queue parks a message, and how late a task is called overdue. */
const PARKED_AT = 10;
const OVERDUE_MS = 2 * 60_000;
/** More entries than a list of a model shows unless told otherwise. */
const MOST_ENTRIES = 5000;
/** What a dialog answers when it could not even ask: it stays open, and has said why. */
const STAY = 'stay';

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

  /** The page stays alive when the person leaves it: each visit reads again. */
  private readonly onAddress = (): void => {
    if (/^#\/?Administration/.test(window.location.hash)) void this.load();
  };

  /** Stops listening for a person who opens the page. */
  private left: () => void = () => {};

  onInit(): void {
    super.onInit();
    const shown = this.byId('admin') as Page;
    this.left = arrival.watch(
      () => /^#\/?Administration/.test(window.location.hash),
      () => shown.getDomRef(),
      () => shown.scrollTo(0, 0),
    );
    const model = new JSONModel({ allowed: false, state: '', isAdmin: false, isOwner: false });
    // Every project and every account is listed, not the first hundred.
    model.setSizeLimit(MOST_ENTRIES);
    this.getView()?.setModel(model, 'admin');
    void this.load();
    window.addEventListener('hashchange', this.onAddress);
  }

  onExit(): void {
    window.removeEventListener('hashchange', this.onAddress);
    this.left();
  }

  onBack(): void {
    nav.to('');
  }

  onRefresh(): void {
    void this.load();
  }

  private read<T>(service: string, path: string): Promise<T> {
    return call.read<T>(`${service}${path}`);
  }

  /** What to say about a call that did not work. */
  private problem(error: unknown): string {
    return call.problemText(error, (key) => this.text(key));
  }

  /** What to say about an answer that refused. */
  private async refusal(answer: Response): Promise<string> {
    return this.problem(new CallError(answer.status, await call.problemOf(answer)));
  }

  private async list<T>(service: string, path: string): Promise<T[]> {
    return (await this.read<{ value: T[] }>(service, path)).value;
  }

  private when(time: string | null | undefined): string {
    return time ? DateFormat.getDateTimeInstance({ style: 'medium' }).format(new Date(time)) : '';
  }

  /**
   * Reads the page. Each part is read for itself: what cannot be read is named, and the rest
   * is shown, with the part that failed as it was read before.
   */
  private async load(): Promise<void> {
    const model = this.model();
    const asked = await person.read();
    if ('problem' in asked) {
      model.setData({ allowed: false, state: this.text('callNoAnswer') });
      return;
    }
    const roles = asked.person.roles ?? [];
    const isAdmin = roles.includes('SystemAdmin');
    const isOwner = roles.includes('ProcessAdmin');
    if (!isAdmin && !isOwner) {
      model.setData({ allowed: false, state: this.text('adminNotAllowed') });
      return;
    }
    const before = model.getData() as Record<string, unknown>;
    const failed: string[] = [];
    /** Reads a part; one that fails is noted by its name and answers nothing. */
    const part = async <T>(name: string, read: Promise<T> | T): Promise<T | undefined> => {
      try {
        return await read;
      } catch (error) {
        failed.push(`${this.text(name)} (${this.problem(error)})`);
        return undefined;
      }
    };
    const page = this.byId('admin') as Control | undefined;
    page?.setBusy(true);
    try {
      const [projects, cursors, accounts, installed, activations, queue] = await Promise.all([
        part(
          'adminProjects',
          isAdmin
            ? this.list<Project & { active: boolean }>(ADMIN, 'Projects?$orderby=name').then(
                (all) => all.filter((project) => project.active),
              )
            : // A process admin manages the templates of every project, also of those whose
              // content they do not see.
              this.list<Project>(TEMPLATE, 'Projects?$orderby=name'),
        ),
        part('adminReading', isAdmin ? this.list<Cursor>(ADMIN, 'ReadingStatus') : []),
        part(
          'adminAccounts',
          isAdmin ? this.list<Account>(ADMIN, 'GitAccounts?$orderby=login') : [],
        ),
        part(
          'adminConnections',
          isAdmin
            ? this.read<{ value: string }>(ADMIN, 'installation()').then(
                (answer) => JSON.parse(answer.value) as Installation,
              )
            : null,
        ),
        part(
          'adminTemplate',
          isOwner ? this.list<Activation>(TEMPLATE, 'Activations?$filter=active eq true') : [],
        ),
        part(
          'adminQueue',
          isAdmin ? this.list<QueueMessage>(ADMIN, 'QueueMessages?$orderby=timestamp') : [],
        ),
      ]);
      if (installed) this.systems = installed.systems.map((system) => system.name);
      model.setData({
        allowed: true,
        state: failed.length > 0 ? this.text('adminPartsNotRead', failed.join('; ')) : '',
        incomplete: failed.length > 0,
        isAdmin,
        isOwner,
        // The rows of the projects are made of three reads: without one of them they stay.
        projects:
          projects && cursors && activations
            ? projects.map((project) => this.projectRow(project, cursors, activations))
            : (before.projects ?? []),
        accounts: accounts
          ? accounts.map((account) => ({
              ...account,
              roles: account.roles
                .split(',')
                .map((role) => this.roleName(role.trim()))
                .join(', '),
              mappedText: this.text('adminMappedBy', this.when(account.mappedAt), account.mappedBy),
            }))
          : (before.accounts ?? []),
        agentsStopped:
          installed === undefined
            ? before.agentsStopped === true
            : installed?.agentsStopped === true,
        connections:
          installed === undefined
            ? (before.connections ?? [])
            : installed
              ? this.connections(installed)
              : [],
        queue: queue ? queue.map((message) => this.queueRow(message)) : (before.queue ?? []),
      });
    } finally {
      page?.setBusy(false);
    }
  }

  private projectRow(project: Project, cursors: Cursor[], activations: Activation[]) {
    const mine = cursors.filter((cursor) => cursor.project_ID === project.ID);
    // A read that stored what it could and left out work items it could not read notes them
    // where a failed read notes its reason. It is told from one by its time: it succeeded.
    const noted = mine.filter((cursor) => cursor.consecutiveFailures > 0);
    const partly = (cursor: Cursor) =>
      cursor.lastSuccessAt !== null && cursor.lastSuccessAt === cursor.lastAttemptAt;
    const failed = noted.find((cursor) => !partly(cursor));
    const leftOut = noted.find(partly);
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
        : leftOut
          ? this.text('adminReadPartly', this.when(last), leftOut.lastError ?? '')
          : last
            ? this.text('adminReadAt', this.when(last))
            : this.text('adminNotReadYet'),
      readingState: failed ? 'Error' : leftOut ? 'Warning' : last ? 'Success' : 'None',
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
    const { cloudAlm, git, model, systems, address, keys } = installed;
    return [
      // First what needs someone: a key that is refused or ends soon.
      ...keys.map((key) => ({
        what: this.text('adminKey', key.label),
        stateText: this.text(key.kind === 'refused' ? 'adminKeyRefused' : 'adminKeyEnds'),
        state: key.kind === 'refused' ? 'Error' : 'Warning',
        icon: 'sap-icon://key',
        detail: key.text,
      })),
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
    done: () => Promise<Response | typeof STAY | undefined>,
    after?: (answer: Response) => Promise<void>,
  ): Dialog {
    const begin = new Button({
      text: plain(confirm),
      type: 'Emphasized',
      press: async () => {
        // Busy until the answer is there: a second press would do the thing twice.
        if (dialog.getBusy()) return;
        dialog.setBusy(true);
        try {
          const answer = await done();
          if (answer === STAY) return;
          if (answer && !answer.ok) {
            MessageBox.error(await this.refusal(answer));
            return;
          }
          if (answer) await after?.(answer);
          dialog.close();
          await this.load();
        } catch (error) {
          MessageBox.error(this.problem(error));
        } finally {
          dialog.setBusy(false);
        }
      },
    });
    // The enter key in a field does what the button does, as in every dialog of UI5.
    for (const control of content) {
      if (control.isA('sap.m.Input')) (control as Input).attachSubmit(() => begin.firePress());
    }
    const dialog = new Dialog({
      // The title is a fixed text. UI5 reads the title of a dialog as a binding once more
      // inside, also when it was escaped: what comes from data is shown in the content.
      title,
      contentWidth: '28rem',
      content: [new VBox({ items: content }).addStyleClass('sapUiSmallMargin')],
      beginButton: begin,
      endButton: new Button({ text: this.text('cancel'), press: () => dialog.close() }),
      afterClose: () => dialog.destroy(),
    });
    this.getView()?.addDependent(dialog);
    dialog.open();
    return dialog;
  }

  /**
   * Whether a field that must be filled is: one that is empty says so at the field, and the
   * dialog asks the backend nothing.
   */
  private filled(input: InputBase): boolean {
    const given = input.getValue().trim() !== '';
    input.setValueState(given ? 'None' : 'Error');
    input.setValueStateText(given ? '' : this.text('adminRequired'));
    if (!given) input.focus();
    return given;
  }

  /**
   * What a person chose in a field with a list, or typed into it: a list names what ECF was
   * shown, and what it was not shown can still be typed.
   */
  private chosen(field: InputBase): string {
    const key = field.isA('sap.m.ComboBox') ? (field as ComboBox).getSelectedKey() : '';
    return key !== '' ? key : field.getValue().trim();
  }

  /** A note in a dialog about a list: that it could not be read, or does not hold everything. */
  private note(text?: string, type: 'Warning' | 'Information' = 'Warning'): MessageStrip {
    // Set as text: what a provider said may contain braces.
    return new MessageStrip({ type, showIcon: true, visible: text !== undefined })
      .setText(text ?? '')
      .addStyleClass('sapUiTinyMarginTop');
  }

  /** Asks a question and answers whether the person said yes. */
  private sure(question: string, action: string): Promise<boolean> {
    const button = plain(action);
    return new Promise((resolve) => {
      MessageBox.confirm(question, {
        actions: [button, MessageBox.Action.CANCEL],
        emphasizedAction: button,
        onClose: (chosen: string | null) => resolve(chosen === button),
      });
    });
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
        const page = this.byId('admin') as Control | undefined;
        page?.setBusy(true);
        try {
          const answer = await done();
          if (!answer.ok) {
            MessageBox.error(await this.refusal(answer));
            return;
          }
          await this.load();
        } catch (error) {
          MessageBox.error(this.problem(error));
        } finally {
          page?.setBusy(false);
        }
      },
    });
  }

  /**
   * A project is chosen from those Cloud ALM shows to ECF. Where Cloud ALM cannot be asked for
   * them, the dialog says so and takes the id of the project.
   */
  async onConnectProject(): Promise<void> {
    const page = this.byId('admin') as Control | undefined;
    let projects: CloudAlmProject[] | undefined;
    let notRead: string | undefined;
    page?.setBusy(true);
    try {
      projects = (await this.list<CloudAlmProject>(ADMIN, 'cloudAlmProjects()')).filter(
        (project) => !project.connected,
      );
    } catch (error) {
      notRead = this.text('adminProjectsNotListed', this.problem(error));
    } finally {
      page?.setBusy(false);
    }
    const id: InputBase = projects
      ? new ComboBox({
          width: '100%',
          showSecondaryValues: true,
          filterSecondaryValues: true,
          // A name of Cloud ALM is set as text, whatever it contains.
          items: projects.map((project) =>
            new ListItem({ key: plain(project.id) })
              .setText(project.name)
              .setAdditionalText(project.id),
          ),
        })
      : new Input({ placeholder: '00000000-0000-0000-0000-000000000000' });
    this.ask(
      this.text('adminConnectProject'),
      this.text('adminConnect'),
      [
        new Text({ text: this.text('adminConnectProjectHelp') }),
        this.note(
          notRead ?? (projects?.length === 0 ? this.text('adminProjectsNone') : undefined),
          notRead === undefined ? 'Information' : 'Warning',
        ),
        ...this.field(this.text(projects ? 'adminProject' : 'adminProjectId'), id),
      ],
      async () =>
        this.filled(id) ? call.post(ADMIN, 'connectProject', { projectId: this.chosen(id) }) : STAY,
      async (answer) => {
        // What ECF tells who connects a project, for example that its reading starts anew.
        const notes = call.notesOf(answer);
        if (notes.length > 0) MessageBox.information(notes.join('\n\n'));
      },
    );
  }

  /**
   * The repository is chosen from those the provider shows to ECF, and the branch from those
   * of the repository. Where a list cannot be read, or does not hold everything, the dialog
   * says so, and the name can be typed.
   */
  async onRepository(event: Event): Promise<void> {
    const project = this.rowOf(event);
    const page = this.byId('admin') as Control | undefined;
    let listed: RepositoryChoice | undefined;
    let notRead: string | undefined;
    page?.setBusy(true);
    try {
      listed = await this.read<RepositoryChoice>(ADMIN, 'repositories()');
    } catch (error) {
      notRead = this.text('adminRepositoriesNotListed', this.problem(error));
    } finally {
      page?.setBusy(false);
    }
    const repository: InputBase = listed
      ? new ComboBox({
          width: '100%',
          value: plain(project.repository ?? ''),
          placeholder: 'owner/name',
          showSecondaryValues: true,
          items: listed.repositories.map((entry) =>
            new ListItem({ key: plain(entry.name) })
              .setText(entry.name)
              .setAdditionalText(entry.private ? this.text('adminRepositoryPrivate') : ''),
          ),
        })
      : new Input({ value: plain(project.repository ?? ''), placeholder: 'owner/name' });
    const branch = new ComboBox({
      width: '100%',
      value: plain(project.branch ?? ''),
      placeholder: this.text('adminDefaultBranch'),
      showSecondaryValues: true,
    });
    const branchNote = this.note();
    /** The branches of the repository named now; none while none is named. */
    const readBranches = async () => {
      const name = this.chosen(repository);
      branch.destroyItems();
      branchNote.setVisible(false);
      if (name === '') return;
      let found: BranchChoice;
      try {
        found = await this.read<BranchChoice>(
          ADMIN,
          `branches(repository='${encodeURIComponent(name.replaceAll("'", "''"))}')`,
        );
      } catch (error) {
        // The answer to a name that was changed meanwhile says nothing about the one named now.
        if (this.chosen(repository) !== name || branch.isDestroyed()) return;
        branchNote
          .setType('Warning')
          .setText(this.text('adminBranchesNotListed', this.problem(error)))
          .setVisible(true);
        return;
      }
      if (this.chosen(repository) !== name || branch.isDestroyed()) return;
      for (const entry of found.branches) {
        branch.addItem(
          new ListItem({ key: plain(entry.name) })
            .setText(entry.name)
            .setAdditionalText(entry.protected ? this.text('adminBranchProtected') : ''),
        );
      }
      if (!found.complete) {
        branchNote
          .setType('Information')
          .setText(this.text('adminBranchesNotAll'))
          .setVisible(true);
      }
    };
    // Another repository has other branches: the one named for the old repository goes.
    repository.attachChange(() => {
      branch.setValue('');
      void readBranches();
    });
    this.ask(
      this.text('adminRepository'),
      this.text('adminConnect'),
      [
        this.about(project.name),
        new Text({ text: this.text('adminRepositoryHelp') }),
        this.note(
          notRead ??
            (listed?.complete === false ? this.text('adminRepositoriesNotAll') : undefined),
          notRead === undefined ? 'Information' : 'Warning',
        ),
        ...this.field(this.text('adminRepository'), repository),
        ...this.field(this.text('adminBranch'), branch),
        branchNote,
      ],
      async () => {
        const name = this.chosen(repository);
        if (name === '') {
          // Nothing to disconnect: a name is missing.
          if (!project.repository) return this.filled(repository) ? undefined : STAY;
          // Runs of the project need the repository: it is not taken away by an empty field alone.
          const sure = await this.sure(
            this.text('adminRepositoryDisconnectQuestion', project.repository, project.name),
            this.text('adminDisconnect'),
          );
          if (!sure) return STAY;
        }
        repository.setValueState('None');
        return call.post(ADMIN, `Projects('${project.ID}')/connectRepository`, {
          repository: name,
          branch: name === '' || this.chosen(branch) === '' ? null : this.chosen(branch),
        });
      },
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
    void readBranches();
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
        // Only what the person changed is sent: two calls, of which the second can be refused
        // after the first was done. What was done then is said, and the page shows it.
        const changes: [string, Select][] = [];
        if (development.getSelectedKey() !== (project.sapSystem ?? '')) {
          changes.push(['development', development]);
        }
        if (sandbox.getSelectedKey() !== (project.sandboxSystem ?? '')) {
          changes.push(['sandbox', sandbox]);
        }
        let done = 0;
        for (const [role, select] of changes) {
          const answer = await name(role, select);
          if (!answer.ok) {
            if (done === 0) return answer;
            MessageBox.error(this.text('adminSystemsHalf', await this.refusal(answer)));
            await this.load();
            return STAY;
          }
          done += 1;
        }
        return undefined;
      },
    );
  }

  async onTemplate(event: Event): Promise<void> {
    const project = this.rowOf(event);
    let available: string[];
    try {
      available = await this.list<string>(TEMPLATE, `available(project='${project.ID}')`);
    } catch (error) {
      MessageBox.error(this.problem(error));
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
      // Without a template of the project there is nothing to check or to activate.
      enabled: available.length > 0,
      press: async () => {
        if (check.getBusy()) return;
        check.setBusy(true);
        try {
          const found = await call.act<Check>(TEMPLATE, 'check', {
            template: template.getSelectedKey(),
            project: project.ID,
          });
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
        } catch (error) {
          result.setText(this.problem(error));
        } finally {
          check.setBusy(false);
        }
      },
    });
    if (available.length === 0) result.setText(this.text('adminNoTemplates'));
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
      async () =>
        available.length === 0
          ? STAY
          : call.post(TEMPLATE, 'activate', {
              project: project.ID,
              template: template.getSelectedKey(),
            }),
      async () => {
        MessageToast.show(this.text('adminActivated', template.getSelectedKey()));
      },
    );
    dialog.getBeginButton()?.setEnabled(available.length > 0);
  }

  /**
   * Who reaches a project (NFR-01, D30): the people of its team in Cloud ALM and those the
   * system admin decided about, with what to grant, refuse and take back.
   */
  onAccess(event: Event): void {
    const project = this.rowOf(event);
    const at = `Projects('${project.ID}')/`;
    const model = new JSONModel({ rows: [] });
    // Every person of the team is listed, not the first hundred.
    model.setSizeLimit(MOST_ENTRIES);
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
        await call.act(ADMIN, `${at}${path}`, body);
        show(await this.list<AccessRow>(ADMIN, `${at}access()`));
        return true;
      } catch (error) {
        MessageBox.error(this.problem(error));
        return false;
      } finally {
        dialog.setBusy(false);
      }
    };
    const person = new Input({ placeholder: plain(this.text('adminAccessNew')), width: '100%' });
    const grant = async () => {
      if (!this.filled(person)) return;
      if (await act('grantAccess', { person: person.getValue().trim() })) person.setValue('');
    };
    person.attachSubmit(() => void grant());
    const table = new Table({
      fixedLayout: false,
      noDataText: plain(this.text('adminAccessNobody')),
      columns: [
        new Column({ header: new Text({ text: plain(this.text('adminAccessPerson')) }) }),
        new Column({ header: new Text({ text: plain(this.text('adminAccessFrom')) }) }),
        new Column({ header: new Text({ text: plain(this.text('adminAccessReaches')) }) }),
        // Named for who does not see the page: the buttons of the row.
        new Column({
          hAlign: 'End',
          header: new InvisibleText({ text: plain(this.text('adminActions')) }),
        }),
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
            new Label({
              text: plain(this.text('adminAccessNewLabel')),
              labelFor: person,
            }).addStyleClass('sapUiSmallMarginTop'),
            new HBox({
              alignItems: 'Center',
              items: [
                person,
                new Button({
                  text: plain(this.text('adminAccessGrant')),
                  press: () => void grant(),
                }).addStyleClass('sapUiTinyMarginBegin'),
              ],
            }),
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
    dialog.setBusy(true);
    void this.list<AccessRow>(ADMIN, `${at}access()`)
      .then(show, (error: unknown) => MessageBox.error(this.problem(error)))
      .finally(() => dialog.setBusy(false));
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
      async () =>
        // Each one is looked at, so that every empty field is marked at once.
        [login, number, person].map((input) => this.filled(input)).every((given) => given)
          ? call.post(ADMIN, 'mapGitAccount', {
              accountId: number.getValue().trim(),
              login: login.getValue().trim(),
              person: person.getValue().trim(),
              roles: roles.getSelectedKeys(),
            })
          : STAY,
      async (answer) => {
        // The name is the one the provider gives the account, whatever was typed.
        const mapped = (await answer.json().catch(() => null)) as Account | null;
        if (mapped?.login) {
          MessageToast.show(this.text('adminAccountMapped', mapped.login, mapped.person));
        }
      },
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
