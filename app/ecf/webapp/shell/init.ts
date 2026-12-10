import ResourceBundle from 'sap/base/i18n/ResourceBundle';
import Avatar from 'sap/m/Avatar';
import Button from 'sap/m/Button';
import Dialog from 'sap/m/Dialog';
import HBox from 'sap/m/HBox';
import IconTabFilter from 'sap/m/IconTabFilter';
import IconTabHeader from 'sap/m/IconTabHeader';
import Image from 'sap/m/Image';
import List from 'sap/m/List';
import MessageToast from 'sap/m/MessageToast';
import Page from 'sap/m/Page';
import Popover from 'sap/m/Popover';
import Select from 'sap/m/Select';
import StandardListItem from 'sap/m/StandardListItem';
import Text from 'sap/m/Text';
import Title from 'sap/m/Title';
import VBox from 'sap/m/VBox';
import ToolHeader from 'sap/tnt/ToolHeader';
import type Component from 'sap/ui/core/Component';
import ComponentContainer from 'sap/ui/core/ComponentContainer';
import EventBus from 'sap/ui/core/EventBus';
import Item from 'sap/ui/core/Item';
import Theming from 'sap/ui/core/Theming';
import type ODataModel from 'sap/ui/model/odata/v4/ODataModel';
import nav from '../nav';
import scope from '../scope';

/**
 * The frame of the application (requirements UI-03, UI-06, D58; architecture, section 7.17):
 * the name and the mark of ECF, the entries, the project every page is scoped to, and the menu
 * of the person who is signed in, with the settings and the text that says what ECF is and is
 * not. The pages themselves are those of the component below it.
 */
const SERVICE = '/odata/v4/run/';
const VERSION = '0.1.0';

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

interface Me {
  id?: string;
  roles?: string[];
  theme?: string;
  project?: string | null;
}

/** The entry the address belongs to. */
const ENTRIES: readonly (readonly [key: string, hash: string, text: string])[] = [
  ['home', '', 'navHome'],
  ['work', '/Work', 'navWork'],
  ['requirements', '/Requirements', 'navRequirements'],
  ['features', '/Features', 'navFeatures'],
  ['pulls', '/PullRequests', 'navPullRequests'],
  ['runs', '/Runs', 'navRuns'],
];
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

async function json<T>(path: string): Promise<T | null> {
  try {
    const answer = await fetch(`${SERVICE}${path}`, { headers: { accept: 'application/json' } });
    return answer.ok ? ((await answer.json()) as T) : null;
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
  const [me, projects] = await Promise.all([
    json<Me>('me()'),
    json<{ value: { ID: string; name: string }[] }>('Projects?$select=ID,name&$orderby=name'),
  ]);
  const known = (projects?.value ?? []).some((project) => project.ID === me?.project);
  scope.setProject(known ? me?.project : '');
  const chosen = THEMES.find((name) => name === me?.theme) ?? 'device';
  if (me) applyTheme(chosen);

  /** Keeps the choice of the person in ECF, and says so when that did not work. */
  const save = async (): Promise<void> => {
    try {
      const answer = await fetch(`${SERVICE}saveSettings`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ theme, project: scope.project() === '' ? null : scope.project() }),
      });
      if (!answer.ok) MessageToast.show(text('settingsNotSaved'));
    } catch {
      MessageToast.show(text('settingsNotSaved'));
    }
  };

  const entries = new IconTabHeader({
    mode: 'Inline',
    selectedKey: entryOf(window.location.hash),
    items: ENTRIES.map(([key, , name]) => new IconTabFilter({ key, text: text(name) })),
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
    },
  });

  // The project every page is scoped to.
  const project = new Select({
    selectedKey: scope.project(),
    tooltip: text('project'),
    maxWidth: '18rem',
    items: [
      new Item({ key: '', text: text('projectAll') }),
      ...(projects?.value ?? []).map((row) => new Item({ key: row.ID, text: row.name })),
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
        ],
      }).addStyleClass('sapUiSmallMargin'),
    ],
    endButton: new Button({ text: text('close'), press: () => about.close() }),
  });

  // The settings: areas on the left, the area chosen on the right. One area so far.
  let before: Theme = theme;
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
  const areas = new List({
    mode: 'SingleSelectMaster',
    items: [
      new StandardListItem({
        title: text('settingsAppearance'),
        icon: 'sap-icon://palette',
        selected: true,
      }),
    ],
  }).addStyleClass('ecfSettingsAreas');
  const settings = new Dialog({
    title: text('settings'),
    contentWidth: '40rem',
    contentHeight: '22rem',
    content: [
      new HBox({
        height: '100%',
        items: [
          areas,
          new VBox({
            items: [
              new Title({ text: text('settingsTheme'), level: 'H3' }).addStyleClass(
                'sapUiSmallMarginBegin sapUiSmallMarginTop',
              ),
              themes,
            ],
          }).addStyleClass('ecfSettingsArea'),
        ],
      }),
    ],
    beginButton: new Button({
      text: text('save'),
      type: 'Emphasized',
      press: () => {
        before = theme;
        void save();
        settings.close();
      },
    }),
    endButton: new Button({ text: text('cancel'), press: () => settings.close() }),
    // Closed without saving, also with the escape key: the theme the person had.
    afterClose: () => {
      if (theme !== before) applyTheme(before);
    },
  });
  const openSettings = () => {
    before = theme;
    const item = themes.getItems().find((candidate) => candidate.data('theme') === theme);
    if (item) themes.setSelectedItem(item);
    settings.open();
  };

  // The person who is signed in: their menu holds the settings, as in Cloud ALM.
  const id = me?.id ?? '';
  const menu = new Popover({
    showHeader: false,
    placement: 'Bottom',
    contentWidth: '18rem',
    content: [
      new VBox({
        items: [
          new Title({ text: id === '' ? text('userUnknown') : id, wrapping: true }),
          new Text({ text: (me?.roles ?? []).join(', ') }).addStyleClass('ecfUserRoles'),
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
        ],
      }),
    ],
  });
  const user = new Avatar({
    initials: initialsOf(id),
    displaySize: 'XS',
    backgroundColor: 'Accent6',
    tooltip: id === '' ? text('userMenu') : text('userMenuOf', id),
    press: () => menu.openBy(user),
  }).addStyleClass('ecfUser');

  const header = new ToolHeader({
    content: [
      new Image({
        src: sap.ui.require.toUrl('ecf/ui/images/ecf-mark.svg'),
        alt: text('appTitle'),
        decorative: false,
        press: () => nav.to(''),
      }).addStyleClass('ecfLogo'),
      new Title({ text: text('appTitle') }),
      // The entries take the room up to the project selector.
      entries,
      project,
      user,
    ],
  });

  new Page({ customHeader: header, enableScrolling: false, content: [container] }).placeAt(
    'content',
  );
}

void start();
