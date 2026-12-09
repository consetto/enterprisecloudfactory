import ResourceBundle from 'sap/base/i18n/ResourceBundle';
import Button from 'sap/m/Button';
import Dialog from 'sap/m/Dialog';
import IconTabFilter from 'sap/m/IconTabFilter';
import IconTabHeader from 'sap/m/IconTabHeader';
import Image from 'sap/m/Image';
import Page from 'sap/m/Page';
import Text from 'sap/m/Text';
import Title from 'sap/m/Title';
import ToolbarSpacer from 'sap/m/ToolbarSpacer';
import VBox from 'sap/m/VBox';
import ToolHeader from 'sap/tnt/ToolHeader';
import ComponentContainer from 'sap/ui/core/ComponentContainer';
import Theming from 'sap/ui/core/Theming';

/**
 * The frame of the application (requirements UI-06; architecture, section 11, point 91): the
 * name and the mark of ECF, the two entries, who is signed in, and the text that says what ECF
 * is and is not. The pages themselves are those of the component below it.
 */
const SERVICE = '/odata/v4/run/';
const VERSION = '0.1.0';

/** The entry the address belongs to. */
const entryOf = (hash: string) => (/^#\/?Runs/.test(hash) ? 'runs' : 'work');

async function start(): Promise<void> {
  const texts = (await ResourceBundle.create({
    bundleUrl: sap.ui.require.toUrl('ecf/ui/i18n/i18n.properties'),
  })) as ResourceBundle;
  const text = (key: string, ...values: string[]) => texts.getText(key, values) ?? key;

  const entries = new IconTabHeader({
    mode: 'Inline',
    selectedKey: entryOf(window.location.hash),
    items: [
      new IconTabFilter({ key: 'work', text: text('navWork') }),
      new IconTabFilter({ key: 'runs', text: text('navRuns') }),
    ],
    select: (event) => {
      window.location.hash = event.getParameter('key') === 'runs' ? '/Runs' : '';
    },
  });
  window.addEventListener('hashchange', () => {
    entries.setSelectedKey(entryOf(window.location.hash));
  });

  const user = new Text({ text: '' }).addStyleClass('ecfUser');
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

  const header = new ToolHeader({
    content: [
      new Image({
        src: sap.ui.require.toUrl('ecf/ui/images/ecf-mark.svg'),
        alt: text('appTitle'),
        decorative: false,
      }).addStyleClass('ecfLogo'),
      new Title({ text: text('appTitle') }),
      entries,
      new ToolbarSpacer(),
      user,
      new Button({ text: text('about'), type: 'Transparent', press: () => about.open() }),
    ],
  });

  new Page({
    customHeader: header,
    enableScrolling: false,
    content: [
      new ComponentContainer({
        name: 'ecf.ui',
        height: '100%',
        async: true,
        manifest: true,
        settings: { id: 'ecf.ui' },
      }),
    ],
  }).placeAt('content');

  // The theme follows the browser also when it changes while the page is open.
  window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', (event) => {
    Theming.setTheme(event.matches ? 'sap_horizon_dark' : 'sap_horizon');
  });

  try {
    const answer = await fetch(`${SERVICE}me()`, { headers: { accept: 'application/json' } });
    if (answer.ok) {
      const me = (await answer.json()) as { id?: string };
      if (me.id) user.setText(text('signedInAs', me.id));
    }
  } catch {
    // Who is signed in is shown where it is known; the pages work without it.
  }
}

void start();
