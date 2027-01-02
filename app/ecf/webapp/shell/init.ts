import ResourceBundle from 'sap/base/i18n/ResourceBundle';
import Avatar from 'sap/m/Avatar';
import BadgeCustomData from 'sap/m/BadgeCustomData';
import Button from 'sap/m/Button';
import CheckBox from 'sap/m/CheckBox';
import Dialog from 'sap/m/Dialog';
import HBox from 'sap/m/HBox';
import IconTabFilter from 'sap/m/IconTabFilter';
import IconTabHeader from 'sap/m/IconTabHeader';
import IllustratedMessage from 'sap/m/IllustratedMessage';
import IllustratedMessageType from 'sap/m/IllustratedMessageType';
import Image from 'sap/m/Image';
import Link from 'sap/m/Link';
import List from 'sap/m/List';
import MessageToast from 'sap/m/MessageToast';
import NotificationListItem from 'sap/m/NotificationListItem';
import Popover from 'sap/m/Popover';
import Select from 'sap/m/Select';
import StandardListItem from 'sap/m/StandardListItem';
import Text from 'sap/m/Text';
import Title from 'sap/m/Title';
import VBox from 'sap/m/VBox';
import type Component from 'sap/ui/core/Component';
import ComponentContainer from 'sap/ui/core/ComponentContainer';
import EventBus from 'sap/ui/core/EventBus';
import DateFormat from 'sap/ui/core/format/DateFormat';
import Item from 'sap/ui/core/Item';
import Theming from 'sap/ui/core/Theming';
import type ODataModel from 'sap/ui/model/odata/v4/ODataModel';
import type { ODataModel$DataReceivedEvent } from 'sap/ui/model/odata/v4/ODataModel';
import call from '../call';
import idle from '../idle';
import nav from '../nav';
import person, { type Person } from '../person';
import plain from '../plain';
import scope from '../scope';
import session from '../session';

/**
 * The frame of the application (requirements UI-03, UI-06, D58; architecture, section 7.17):
 * the name and the mark of ECF, the entries, the project every page is scoped to, and the menu
 * of the person who is signed in, with the settings and the text that says what ECF is and is
 * not. The pages themselves are those of the component below it.
 */
const SERVICE = '/odata/v4/run/';
const VERSION = '0.1.0';
/** Where ECF is presented: the last line of "About". */
const WEBSITE = 'https://enterprisecloudfactory.com/';

/** The themes a person can choose, in the order of the settings. */
const THEMES = ['device', 'light', 'dark', 'contrast-black', 'contrast-white'] as const;
type Theme = (typeof THEMES)[number];
const UI5_THEME: Record<Exclude<Theme, 'device'>, string> = {
  light: 'sap_horizon',
  dark: 'sap_horizon_dark',
  'contrast-black': 'sap_horizon_hcb',
  'contrast-white': 'sap_horizon_hcw',
};
const THEME_TEXT: Record<Theme, string> = {
  device: 'themeDevice',
  light: 'themeLight',
  dark: 'themeDark',
  'contrast-black': 'themeContrastBlack',
  'contrast-white': 'themeContrastWhite',
};

/** A notification, as the backend returns it (`notifications()`). */
interface Note {
  run: string;
  /** `outdated`: the check of a tested feature no longer holds; `feature` is that feature. */
  kind: 'waiting' | 'failed' | 'due' | 'outdated' | 'key';
  feature?: string | null;
  displayId: string;
  title: string | null;
  text: string | null;
  detail: string | null;
  since: string | null;
  dueAt: string | null;
  overdue: boolean;
  seen: boolean;
}
/** The kinds of notifications, with the switch of each in the settings. */
const NOTE_KINDS = ['waiting', 'failed', 'due'] as const;
/** How often the bell asks whether there is something new. */
const NOTES_EVERY_MS = 60_000;

/**
 * The entries, each with the roles it is shown to (none named: to everyone). The pages of the
 * administration and of the audit record have an entry for who can use them, so that the frame
 * says where the person is there too.
 */
const ENTRIES: readonly (readonly [key: string, hash: string, text: string, roles?: string[]])[] = [
  ['home', '', 'navHome'],
  ['work', '/Work', 'navWork'],
  ['requirements', '/Requirements', 'navRequirements'],
  ['features', '/Features', 'navFeatures'],
  ['pulls', '/PullRequests', 'navPullRequests'],
  ['runs', '/Runs', 'navRuns'],
  ['admin', '/Administration', 'navAdmin', ['SystemAdmin', 'ProcessAdmin']],
  ['audit', '/Audit', 'navAudit', ['Auditor']],
];
/** The entry the address belongs to. */
const entryOf = (hash: string) =>
  ENTRIES.find(
    ([, start]) => start !== '' && new RegExp(`^#/?${start.slice(1)}`).test(hash),
  )?.[0] ?? 'home';
const HASH_OF: Record<string, string> = Object.fromEntries(
  ENTRIES.map(([key, hash]) => [key, hash]),
);

/** One or two letters for a person: of the parts of their name, or its beginning. */
function initialsOf(id: string): string {
  const parts = (id.split('@')[0] ?? '').split(/[^A-Za-z]+/).filter((part) => part !== '');
  const letters =
    parts.length > 1
      ? `${(parts[0] as string)[0]}${(parts[1] as string)[0]}`
      : (parts[0] ?? '').slice(0, 2);
  return letters.toUpperCase();
}

const device = window.matchMedia('(prefers-color-scheme: dark)');
let theme: Theme = 'device';

/** Shows the theme, and keeps the choice in this browser for the next start of the page. */
function applyTheme(choice: Theme): void {
  theme = choice;
  Theming.setTheme(
    choice === 'device' ? (device.matches ? UI5_THEME.dark : UI5_THEME.light) : UI5_THEME[choice],
  );
  try {
    window.localStorage.setItem('ecf.theme', choice);
  } catch {
    // A browser that keeps nothing: the page starts as the device says and corrects itself.
  }
}
device.addEventListener('change', () => {
  if (theme === 'device') applyTheme('device');
});

/** Reads from the run service; nothing when it did not answer or refused. */
async function json<T>(path: string): Promise<T | null> {
  try {
    return await call.read<T>(`${SERVICE}${path}`);
  } catch {
    return null;
  }
}

async function start(): Promise<void> {
  const texts = (await ResourceBundle.create({
    bundleUrl: sap.ui.require.toUrl('ecf/ui/i18n/i18n.properties'),
    // The texts are English only so far: no other file is asked for.
    supportedLocales: [''],
    fallbackLocale: '',
  })) as ResourceBundle;
  const text = (key: string, ...values: string[]) => texts.getText(key, values) ?? key;

  // Who is signed in and what they chose, before the first page reads: the pages start in the
  // project the person left, and in their theme.
  const [asked, projects] = await Promise.all([
    person.read(),
    json<{ value: { ID: string; name: string }[] }>('Projects?$select=ID,name&$orderby=name'),
  ]);

  /** The mark and the name of ECF, as the first row of the frame shows them. */
  const brand = () => [
    new Image({
      src: sap.ui.require.toUrl('ecf/ui/images/ecf-mark.svg'),
      alt: text('appTitle'),
      decorative: false,
      press: () => nav.to(''),
    }).addStyleClass('ecfLogo'),
    new Title({ text: text('appTitle'), level: 'H1' }).addStyleClass('ecfName'),
  ];

  if ('problem' in asked) {
    // No page of ECF can be shown: the person has no role of it, or the backend does not
    // answer. Said in the frame, in place of pages that would stay empty.
    const none = asked.problem === 'no-role';
    const message = new IllustratedMessage({
      illustrationType: none
        ? IllustratedMessageType.UnableToLoad
        : IllustratedMessageType.Connection,
      title: text(none ? 'startNoRoleTitle' : 'startNoAnswerTitle'),
      description: text(none ? 'startNoRoleText' : 'startNoAnswerText'),
      enableVerticalResponsiveness: true,
      additionalContent: none
        ? []
        : [
            new Button({
              text: text('startAgain'),
              type: 'Emphasized',
              press: () => window.location.reload(),
            }),
          ],
    });
    new VBox({
      renderType: 'Bare',
      height: '100%',
      items: [
        new HBox({ renderType: 'Bare', alignItems: 'Center', items: brand() }).addStyleClass(
          'ecfShell',
        ),
        new VBox({ renderType: 'Bare', items: [message] }).addStyleClass('ecfPages'),
      ],
    })
      .addStyleClass('ecfFrame')
      .placeAt('content');
    return;
  }
  const me: Person = asked.person;
  const roles = me.roles ?? [];
  const known = (projects?.value ?? []).some((project) => project.ID === me.project);
  scope.setProject(known ? me.project : '');
  const chosen = THEMES.find((name) => name === me.theme) ?? 'device';
  applyTheme(chosen);

  // Which notifications the person wants: all of them without a choice.
  const notify = {
    waiting: me.notifyWaiting !== false,
    failed: me.notifyFailed !== false,
    due: me.notifyDue !== false,
  };

  /** Keeps the choice of the person in ECF, and says so when that did not work. */
  const save = async (): Promise<void> => {
    try {
      const answer = await call.post(SERVICE, 'saveSettings', {
        theme,
        project: scope.project() === '' ? null : scope.project(),
        notifyWaiting: notify.waiting,
        notifyFailed: notify.failed,
        notifyDue: notify.due,
      });
      if (!answer.ok) MessageToast.show(text('settingsNotSaved'));
    } catch {
      MessageToast.show(text('settingsNotSaved'));
    }
  };

  const entries = new IconTabHeader({
    mode: 'Inline',
    selectedKey: entryOf(window.location.hash),
    items: ENTRIES.filter(
      ([, , , forRoles]) => !forRoles || forRoles.some((role) => roles.includes(role)),
    ).map(([key, , name]) => new IconTabFilter({ key, text: text(name) })),
    select: (event) => {
      nav.to(HASH_OF[event.getParameter('key') as string] ?? '');
    },
  });
  entries.addStyleClass('ecfEntries');
  window.addEventListener('hashchange', () => {
    entries.setSelectedKey(entryOf(window.location.hash));
  });

  let component: Component | undefined;
  const container = new ComponentContainer({
    name: 'ecf.ui',
    height: '100%',
    async: true,
    manifest: true,
    settings: { id: 'ecf.ui' },
    componentCreated: (event) => {
      component = event.getParameter('component');
      // A list that is refused because the session has ended leads to the sign-in, as every
      // other call does.
      (component?.getModel() as ODataModel | undefined)?.attachDataReceived(
        (received: ODataModel$DataReceivedEvent) => {
          const error = received.getParameter('error') as { status?: number } | undefined;
          if (error?.status === 401) session.signIn();
        },
      );
    },
  });

  // The project every page is scoped to.
  const project = new Select({
    selectedKey: scope.project(),
    tooltip: text('project'),
    maxWidth: '18rem',
    items: [
      new Item({ key: '', text: text('projectAll') }),
      ...(projects?.value ?? []).map((row) => new Item({ key: row.ID, text: plain(row.name) })),
    ],
    change: (event) => {
      scope.setProject(event.getParameter('selectedItem')?.getKey() ?? '');
      const model = component?.getModel() as ODataModel | undefined;
      if (model) {
        model.changeHttpHeaders(scope.headers());
        model.refresh();
      }
      EventBus.getInstance().publish('ecf', 'scope');
      void save();
    },
  }).addStyleClass('ecfProject');

  const about = new Dialog({
    title: text('aboutTitle'),
    contentWidth: '32rem',
    content: [
      new VBox({
        items: [
          new Text({ text: text('aboutText') }),
          new Text({ text: text('aboutNoSap') }).addStyleClass('sapUiSmallMarginTop'),
          new Text({ text: text('aboutVersion', VERSION) }).addStyleClass('sapUiSmallMarginTop'),
          new Link({ text: WEBSITE, href: WEBSITE, target: '_blank' }).addStyleClass(
            'sapUiSmallMarginTop',
          ),
        ],
      }).addStyleClass('sapUiSmallMargin'),
    ],
    endButton: new Button({ text: text('close'), press: () => about.close() }),
  });

  // The settings: areas on the left, the area chosen on the right.
  let before: Theme = theme;
  let notifyBefore = { ...notify };
  const themes = new List({
    mode: 'SingleSelectLeft',
    includeItemInSelection: true,
    items: THEMES.map((name) =>
      new StandardListItem({
        title: text(THEME_TEXT[name]),
        description: name === 'device' ? text('themeDeviceHint') : '',
      }).data('theme', name),
    ),
    // The choice shows at once; it is kept when the person saves.
    selectionChange: (event) => {
      applyTheme(event.getParameter('listItem')?.data('theme') as Theme);
    },
  });
  const switches = NOTE_KINDS.map(
    (kind) =>
      new CheckBox({
        text: text(`notifyKind.${kind}`),
        selected: notify[kind],
        select: (event) => {
          notify[kind] = event.getParameter('selected') === true;
        },
      }),
  );
  const appearance = new VBox({
    items: [
      new Title({ text: text('settingsTheme'), level: 'H3' }).addStyleClass(
        'sapUiSmallMarginBegin sapUiSmallMarginTop',
      ),
      themes,
    ],
  }).addStyleClass('ecfSettingsArea');
  const notifications = new VBox({
    visible: false,
    items: [
      new Title({ text: text('settingsNotify'), level: 'H3' }).addStyleClass(
        'sapUiSmallMarginBegin sapUiSmallMarginTop',
      ),
      new Text({ text: text('settingsNotifyHint') }).addStyleClass(
        'sapUiSmallMarginBegin sapUiTinyMarginTop ecfUserRoles',
      ),
      new VBox({ items: switches }).addStyleClass('sapUiTinyMarginBegin sapUiTinyMarginTop'),
    ],
  }).addStyleClass('ecfSettingsArea');
  const areas = new List({
    mode: 'SingleSelectMaster',
    items: [
      new StandardListItem({
        title: text('settingsAppearance'),
        icon: 'sap-icon://palette',
        selected: true,
      }).data('area', 'appearance'),
      new StandardListItem({
        title: text('settingsNotifications'),
        icon: 'sap-icon://bell',
      }).data('area', 'notifications'),
    ],
    selectionChange: (event) => {
      const area = event.getParameter('listItem')?.data('area');
      appearance.setVisible(area === 'appearance');
      notifications.setVisible(area === 'notifications');
    },
  }).addStyleClass('ecfSettingsAreas');
  const settings = new Dialog({
    title: text('settings'),
    contentWidth: '40rem',
    contentHeight: '22rem',
    content: [
      new HBox({
        height: '100%',
        items: [areas, appearance, notifications],
      }),
    ],
    beginButton: new Button({
      text: text('save'),
      type: 'Emphasized',
      press: () => {
        before = theme;
        notifyBefore = { ...notify };
        void save().then(() => loadNotes());
        settings.close();
      },
    }),
    endButton: new Button({ text: text('cancel'), press: () => settings.close() }),
    // Closed without saving, also with the escape key: the theme the person had.
    afterClose: () => {
      if (theme !== before) applyTheme(before);
      Object.assign(notify, notifyBefore);
    },
  });
  const openSettings = () => {
    before = theme;
    notifyBefore = { ...notify };
    const item = themes.getItems().find((candidate) => candidate.data('theme') === theme);
    if (item) themes.setSelectedItem(item);
    NOTE_KINDS.forEach((kind, index) => {
      switches[index]?.setSelected(notify[kind]);
    });
    settings.open();
  };

  // The bell: what the person should know of without looking for it (requirements D58).
  const when = (time: string | null) =>
    time ? DateFormat.getDateTimeInstance({ style: 'medium' }).format(new Date(time)) : '';
  const noteList = new List({ noDataText: text('notesNone'), showSeparators: 'Inner' });
  const badge = new BadgeCustomData({ key: 'badge', value: '', visible: false });
  const notes = new Popover({
    title: text('notes'),
    placement: 'Bottom',
    contentWidth: '28rem',
    content: [noteList],
    // The number at the bell goes when the list closes: the bell is not drawn again while the
    // list hangs on it.
    afterClose: () => {
      badge.setVisible(false);
    },
  });
  const bell = new Button({
    icon: 'sap-icon://bell',
    type: 'Transparent',
    tooltip: text('notes'),
    customData: [badge],
    press: () => {
      void loadNotes().then(() => {
        notes.openBy(bell);
        // What is shown now counts as seen: the bell counts what comes after.
        void call.post(SERVICE, 'notificationsSeen').catch(() => undefined);
      });
    },
  }).addStyleClass('ecfBell');
  /** Reads the notifications, fills the list and counts what is new at the bell. */
  async function loadNotes(): Promise<void> {
    const answer = await json<{ value: Note[] }>('notifications()');
    if (!answer) return;
    const fresh = answer.value.filter((note) => !note.seen).length;
    badge.setValue(fresh > 99 ? '99+' : String(fresh));
    badge.setVisible(fresh > 0);
    noteList.destroyItems();
    for (const note of answer.value) {
      const description =
        note.kind === 'due'
          ? note.overdue
            ? text('noteOverdue')
            : text('noteDue', when(note.dueAt))
          : [note.text, note.detail].filter((part) => part).join(': ');
      noteList.addItem(
        new NotificationListItem({
          title: plain([note.displayId, note.title].filter((part) => part).join(' · ')),
          description: plain(description),
          datetime: note.kind === 'due' ? '' : when(note.since),
          priority:
            note.kind === 'failed' || note.kind === 'key' || note.overdue
              ? 'High'
              : note.kind === 'due' || note.kind === 'outdated'
                ? 'Medium'
                : 'None',
          unread: !note.seen,
          showCloseButton: false,
          // A press opens the run the notification is about; for a check that is outdated,
          // the feature, where it can be checked again.
          type: 'Active',
          press: () => {
            notes.close();
            if (note.kind === 'key') {
              nav.to('/Administration');
              return;
            }
            nav.to(
              note.kind === 'outdated' && note.feature
                ? `/Features('${encodeURIComponent(note.feature)}')`
                : `/Runs(${note.run})`,
            );
          },
        }),
      );
    }
  }
  void loadNotes();
  // Only while the person is at the page: a page left open asks nothing, so that the session
  // ends when the person has gone.
  window.setInterval(() => {
    if (idle.attended() && !notes.isOpen()) void loadNotes();
  }, NOTES_EVERY_MS);
  // A person who comes back to the page after their session has ended is signed in again at
  // once, not at their first click: the notifications are read, and a refusal loads the page.
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && !notes.isOpen()) void loadNotes();
  });

  // The person who is signed in: their menu holds the settings, as in Cloud ALM.
  const id = me.id ?? '';
  const menu = new Popover({
    showHeader: false,
    placement: 'Bottom',
    contentWidth: '18rem',
    content: [
      new VBox({
        items: [
          new Title({ text: id === '' ? text('userUnknown') : plain(id), wrapping: true }),
          new Text({
            text: plain(
              roles
                .map((role) => {
                  const found = text(`ecfRole.${role}`);
                  return found === `ecfRole.${role}` ? role : found;
                })
                .join(', '),
            ),
          }).addStyleClass('ecfUserRoles'),
        ],
      }).addStyleClass('sapUiSmallMargin'),
      new List({
        items: [
          new StandardListItem({
            title: text('settings'),
            icon: 'sap-icon://action-settings',
            type: 'Active',
            press: () => {
              menu.close();
              openSettings();
            },
          }),
          new StandardListItem({
            title: text('about'),
            icon: 'sap-icon://hint',
            type: 'Active',
            press: () => {
              menu.close();
              about.open();
            },
          }),
          // Only where a router keeps the session: a developer machine has none to end.
          ...(me.signOut
            ? [
                new StandardListItem({
                  title: text('signOut'),
                  icon: 'sap-icon://log',
                  type: 'Active',
                  press: () => {
                    menu.close();
                    void session.signOut(me.signOut as string, SERVICE).then((left) => {
                      if (left === false) MessageToast.show(text('signOutFailed'));
                    });
                  },
                }),
              ]
            : []),
        ],
      }),
    ],
  });
  const user = new Avatar({
    initials: initialsOf(id),
    displaySize: 'Custom',
    customDisplaySize: '2.25rem',
    customFontSize: '0.875rem',
    backgroundColor: 'Accent6',
    tooltip: id === '' ? text('userMenu') : plain(text('userMenuOf', id)),
    press: () => menu.openBy(user),
  }).addStyleClass('ecfUser');

  // The frame, in two rows as Cloud ALM has them: who and where on top, the entries below.
  const shell = new HBox({
    renderType: 'Bare',
    alignItems: 'Center',
    items: [
      ...brand(),
      new HBox({
        renderType: 'Bare',
        alignItems: 'Center',
        items: [project, bell, user],
      }).addStyleClass('ecfShellEnd'),
    ],
  }).addStyleClass('ecfShell');
  const navigation = new HBox({ renderType: 'Bare', items: [entries] }).addStyleClass('ecfNav');
  container.addStyleClass('ecfPages');

  new VBox({ renderType: 'Bare', height: '100%', items: [shell, navigation, container] })
    .addStyleClass('ecfFrame')
    .placeAt('content');
}

void start();
