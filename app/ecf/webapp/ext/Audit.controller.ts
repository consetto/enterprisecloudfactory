import type ResourceBundle from 'sap/base/i18n/ResourceBundle';
import PageController from 'sap/fe/core/PageController';
import Button from 'sap/m/Button';
import Dialog from 'sap/m/Dialog';
import MessageBox from 'sap/m/MessageBox';
import MessageToast from 'sap/m/MessageToast';
import Text from 'sap/m/Text';
import VBox from 'sap/m/VBox';
import type Event from 'sap/ui/base/Event';
import type Control from 'sap/ui/core/Control';
import DateFormat from 'sap/ui/core/format/DateFormat';
import File from 'sap/ui/core/util/File';
import JSONModel from 'sap/ui/model/json/JSONModel';
import type ResourceModel from 'sap/ui/model/resource/ResourceModel';
import call from '../call';
import nav from '../nav';
import plain from '../plain';
import session from '../session';

const RUN = '/odata/v4/run/';
const AUDIT = '/odata/v4/audit/';
/** How many events the page reads at a time, and how many an export takes at most. */
const PAGE = 50;
const EXPORT_PAGE = 1000;
const EXPORT_MOST = 100_000;

interface AuditEvent {
  sequence: string;
  time: string;
  actorKind: string;
  actorId: string;
  action: string;
  subjectType: string;
  subjectId: string;
  details: string;
  previousHash: string;
  hash: string;
}
interface Verification {
  intact: boolean;
  verified: string;
  headSequence: string | null;
  headHash: string | null;
  brokenAt: string | null;
  reason: string | null;
  finishedAt: string;
  requestedBy: string;
}
const COLUMNS: readonly (keyof AuditEvent)[] = [
  'sequence',
  'time',
  'actorKind',
  'actorId',
  'action',
  'subjectType',
  'subjectId',
  'details',
  'previousHash',
  'hash',
];

/** What the address asks to be shown: `#/Audit?search=<text>`, for example the id of a run. */
const searchOfAddress = (): string =>
  new URLSearchParams(window.location.hash.split('?')[1] ?? '').get('search') ?? '';

/**
 * The audit record, for auditors (requirements UI-16, GOV-01): every event as it was written,
 * newest first, to search and to export, and whether the record still is what was written. The
 * page reads and has verified; it cannot change the record, and neither can the service.
 *
 * @namespace ecf.ui.ext
 */
export default class AuditController extends PageController {
  private text(key: string, ...values: string[]): string {
    const texts = (
      this.getAppComponent().getModel('i18n') as ResourceModel
    ).getResourceBundle() as ResourceBundle;
    return texts.getText(key, values) ?? key;
  }

  private model(): JSONModel {
    return this.getView()?.getModel('audit') as JSONModel;
  }

  onInit(): void {
    super.onInit();
    this.getView()?.setModel(
      new JSONModel({ allowed: false, state: '', search: searchOfAddress(), events: [] }),
      'audit',
    );
    void this.load();
    // The page stays alive when the person leaves it: each visit reads again.
    window.addEventListener('hashchange', () => {
      if (!/^#\/?Audit/.test(window.location.hash)) return;
      this.model().setProperty('/search', searchOfAddress());
      void this.load();
    });
  }

  onBack(): void {
    nav.to('');
  }

  onRefresh(): void {
    void this.load();
  }

  onSearch(): void {
    void this.readEvents(false);
  }

  onMore(): void {
    void this.readEvents(true);
  }

  private when(time: string | null | undefined): string {
    return time ? DateFormat.getDateTimeInstance({ style: 'medium' }).format(new Date(time)) : '';
  }

  private async read<T>(service: string, path: string): Promise<T> {
    const answer = await session.request(`${service}${path}`, {
      headers: { accept: 'application/json' },
    });
    if (!answer.ok) throw new Error((await call.problemOf(answer)) ?? String(answer.status));
    return (await answer.json()) as T;
  }

  /** The events that match the search, a part of them, newest first. */
  private async events(skip: number, top: number): Promise<{ count: number; value: AuditEvent[] }> {
    const search = String(this.model().getProperty('/search') ?? '')
      .trim()
      .toLowerCase()
      .replaceAll("'", "''");
    const filter =
      search === ''
        ? ''
        : `&$filter=${encodeURIComponent(
            ['action', 'subjectId', 'subjectType', 'actorId', 'details']
              .map((field) => `contains(tolower(${field}),'${search}')`)
              .join(' or '),
          )}`;
    const answer = await this.read<{ '@odata.count': number; value: AuditEvent[] }>(
      AUDIT,
      `Events?$count=true&$orderby=${encodeURIComponent('sequence desc')}&$top=${top}&$skip=${skip}${filter}`,
    );
    return { count: answer['@odata.count'], value: answer.value };
  }

  private async load(): Promise<void> {
    const model = this.model();
    try {
      const me = await this.read<{ roles?: string[] }>(RUN, 'me()');
      if (me.roles?.includes('Auditor') !== true) {
        model.setProperty('/allowed', false);
        model.setProperty('/state', this.text('auditNotAllowed'));
        return;
      }
      model.setProperty('/allowed', true);
      model.setProperty('/state', '');
      await Promise.all([this.readVerification(), this.readEvents(false)]);
    } catch (error) {
      model.setProperty('/allowed', false);
      model.setProperty('/state', this.text('adminNotRead', (error as Error).message));
    }
  }

  private async readEvents(more: boolean): Promise<void> {
    const model = this.model();
    const shown = more ? ((model.getProperty('/events') as unknown[]) ?? []) : [];
    try {
      const found = await this.events(shown.length, PAGE);
      const events = [
        ...shown,
        ...found.value.map((event) => ({
          ...event,
          timeText: this.when(event.time),
          detailsText: event.details === '{}' ? '' : event.details,
        })),
      ];
      model.setProperty('/events', events);
      model.setProperty('/more', events.length < found.count);
      model.setProperty(
        '/heading',
        this.text('auditEvents', String(events.length), String(found.count)),
      );
    } catch (error) {
      MessageBox.error(this.text('adminNotRead', (error as Error).message));
    }
  }

  private shown(verification: Verification | undefined) {
    if (!verification) {
      return {
        icon: 'sap-icon://question-mark',
        state: 'None',
        text: this.text('auditNeverVerified'),
        detail: '',
      };
    }
    const by =
      verification.requestedBy === 'system'
        ? this.text('auditBySchedule')
        : verification.requestedBy;
    return verification.intact
      ? {
          icon: 'sap-icon://sys-enter-2',
          state: 'Success',
          text: this.text('auditIntact'),
          detail: this.text(
            'auditIntactDetail',
            verification.verified,
            this.when(verification.finishedAt),
            by,
            (verification.headHash ?? '').slice(0, 16),
          ),
        }
      : {
          icon: 'sap-icon://error',
          state: 'Error',
          text: this.text('auditBroken'),
          detail: this.text(
            'auditBrokenDetail',
            verification.brokenAt ?? '',
            verification.reason ?? '',
            this.when(verification.finishedAt),
            by,
          ),
        };
  }

  private async readVerification(): Promise<void> {
    const [last] = (
      await this.read<{ value: Verification[] }>(
        AUDIT,
        `Verifications?$top=1&$orderby=${encodeURIComponent('finishedAt desc')}`,
      )
    ).value;
    this.model().setProperty('/verification', this.shown(last));
  }

  /** Has the whole record verified now, and shows the outcome. */
  async onVerify(): Promise<void> {
    const button = this.getView()?.byId('auditVerify') as Button | undefined;
    button?.setBusy(true);
    try {
      const answer = await call.post(AUDIT, 'verify');
      if (!answer.ok) {
        MessageBox.error((await call.problemOf(answer)) ?? this.text('adminRefused'));
        return;
      }
      this.model().setProperty('/verification', this.shown((await answer.json()) as Verification));
    } catch {
      MessageBox.error(this.text('adminRefused'));
    } finally {
      button?.setBusy(false);
    }
  }

  /** One event with everything the record holds of it, also what chains it to the one before. */
  onEvent(event: Event): void {
    const row = (event.getSource() as Control)
      .getBindingContext('audit')
      ?.getObject() as AuditEvent;
    let details = row.details;
    try {
      details = JSON.stringify(JSON.parse(row.details), null, 2);
    } catch {
      // As it is written.
    }
    const line = (label: string, value: string) =>
      new VBox({
        items: [
          new Text({ text: label }).addStyleClass('ecfAdminNote'),
          // Set, not given at creation: the details are JSON, and their braces are text.
          new Text().setText(value).addStyleClass('ecfAuditValue'),
        ],
      }).addStyleClass('sapUiTinyMarginBottom');
    const dialog = new Dialog({
      title: plain(this.text('auditEvent', row.sequence)),
      contentWidth: '40rem',
      content: [
        new VBox({
          items: [
            line(this.text('auditTime'), `${this.when(row.time)} (${row.time})`),
            line(this.text('auditActor'), `${row.actorId} (${row.actorKind})`),
            line(this.text('auditAction'), row.action),
            line(this.text('auditSubject'), `${row.subjectType} ${row.subjectId}`),
            line(this.text('auditDetails'), details),
            line(this.text('auditHash'), row.hash),
            line(this.text('auditPreviousHash'), row.previousHash),
          ],
        }).addStyleClass('sapUiSmallMargin'),
      ],
      endButton: new Button({ text: this.text('close'), press: () => dialog.close() }),
      afterClose: () => dialog.destroy(),
    });
    this.getView()?.addDependent(dialog);
    dialog.open();
  }

  /** Saves the events that match the search as a file, oldest first, as they are written. */
  async onExport(): Promise<void> {
    const button = this.getView()?.byId('auditExport') as Button | undefined;
    button?.setBusy(true);
    try {
      const all: AuditEvent[] = [];
      for (;;) {
        const found = await this.events(all.length, EXPORT_PAGE);
        all.push(...found.value);
        if (found.value.length === 0 || all.length >= found.count || all.length >= EXPORT_MOST)
          break;
      }
      const cell = (value: unknown) => `"${String(value ?? '').replaceAll('"', '""')}"`;
      const lines = [
        COLUMNS.join(','),
        ...all.reverse().map((event) => COLUMNS.map((column) => cell(event[column])).join(',')),
      ];
      File.save(lines.join('\r\n'), 'ecf-audit-record', 'csv', 'text/csv', 'utf-8', true);
      MessageToast.show(this.text('auditExported', String(all.length)));
    } catch (error) {
      MessageBox.error(this.text('adminNotRead', (error as Error).message));
    } finally {
      button?.setBusy(false);
    }
  }
}
