import Control from 'sap/ui/core/Control';
import type { MetadataOptions } from 'sap/ui/core/Element';
import type RenderManager from 'sap/ui/core/RenderManager';

const STATES = ['None', 'Critical', 'Error'];
const ACCENTS = ['blue', 'indigo', 'teal', 'green', 'mango', 'grey'];

/**
 * A tile of the home page: an area of ECF with its symbol, the number that says whether there is
 * something to do, and a line below it. The whole tile is one link, for the mouse and for the
 * keyboard. The look is in css/style.css, in the colours of the theme the person chose.
 *
 * @namespace ecf.ui.control
 */
export default class Tile extends Control {
  static readonly metadata: MetadataOptions = {
    properties: {
      title: { type: 'string', defaultValue: '' },
      subtitle: { type: 'string', defaultValue: '' },
      icon: { type: 'sap.ui.core.URI', defaultValue: '' },
      /** The number, or nothing for a tile that only leads somewhere. */
      value: { type: 'string', defaultValue: '' },
      /** `None`, `Critical` or `Error`: what the number says, shown by its colour. */
      state: { type: 'string', defaultValue: 'None' },
      footer: { type: 'string', defaultValue: '' },
      /** The colour of the symbol: `blue`, `indigo`, `teal`, `green`, `mango` or `grey`. */
      accent: { type: 'string', defaultValue: 'blue' },
    },
    events: { press: {} },
  };

  static renderer = {
    apiVersion: 2,
    render(rm: RenderManager, tile: Tile): void {
      const of = (name: string) => String(tile.getProperty(name) ?? '');
      const state = STATES.includes(of('state')) ? of('state') : 'None';
      const accent = ACCENTS.includes(of('accent')) ? of('accent') : 'blue';
      const said = [of('title'), of('subtitle'), of('value'), of('footer')].filter((part) => part);

      rm.openStart('div', tile)
        .class('ecfTile')
        .class(`ecfTile-${accent}`)
        .attr('role', 'link')
        .attr('tabindex', '0')
        .attr('aria-label', said.join(', '))
        .openEnd();

      rm.openStart('div').class('ecfTileTop').openEnd();
      rm.openStart('span').class('ecfTileChip').attr('aria-hidden', 'true').openEnd();
      if (of('icon')) rm.icon(of('icon'), ['ecfTileIcon']);
      rm.close('span');
      rm.openStart('span').class('ecfTileArrow').attr('aria-hidden', 'true').openEnd();
      rm.icon('sap-icon://arrow-right', ['ecfTileIcon']);
      rm.close('span');
      rm.close('div');

      rm.openStart('div').class('ecfTileTitle').openEnd().text(of('title')).close('div');
      rm.openStart('div').class('ecfTileSub').openEnd().text(of('subtitle')).close('div');

      rm.openStart('div').class('ecfTileEnd').openEnd();
      if (of('value') !== '') {
        rm.openStart('div')
          .class('ecfTileValue')
          .class(`ecfTileValue-${state}`)
          .openEnd()
          .text(of('value'))
          .close('div');
      }
      rm.openStart('div').class('ecfTileFooter').openEnd().text(of('footer')).close('div');
      rm.close('div');

      rm.close('div');
    },
  };

  onclick(): void {
    this.fireEvent('press');
  }

  onsapenter(): void {
    this.fireEvent('press');
  }

  /** Space would scroll the page; on a tile it follows the link, as on a button. */
  onsapspace(event: Event): void {
    event.preventDefault();
    this.fireEvent('press');
  }
}
