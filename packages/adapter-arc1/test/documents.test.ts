import { describe, expect, it } from 'vitest';
import { readDocument, writeDocument } from '../src/documents.ts';

/** As ARC-1 1.11.0 was seen to give the document of a behavior definition on A4H. */
const AT = '/sap/bc/adt/bo/behaviordefinitions/zr_flight/source/main';
const LIST = `<!-- arc1:ktd-meta — read-only context below; SAPWrite ignores it -->
Nodes: 4 (2 with no text yet, listed under "empty"). Address one with a "## <name>" section.
root: ZR_FLIGHT
base: ${AT}
BDEF/BSO (1): ZR_FLIGHT.create
BDEF/BAE (1): ${AT}#type=BDEF/BAE;name=ZR_FLIGHT
BDEF/BAC (1): ZR_FLIGHT.Cancel
empty (2): ZR_FLIGHT.create, ${AT}#type=BDEF/BAE;name=ZR_FLIGHT`;
const ALONE = LIST.slice(0, LIST.indexOf('\nbase:'));
const cancel = `${AT}#type=BDEF/BAC;name=ZR_FLIGHT.Cancel`;

describe('a document as ARC-1 gives and takes it', () => {
  it('has the text of each node below a heading with its address', () => {
    const { sections } = readDocument(
      'ZR_FLIGHT',
      `## ZR_FLIGHT\n\nFlights.\n\n## Where from\n\nA table.\n\n## ${cancel}\n\nEnds it.\n\n\n${LIST}`,
    );
    expect(sections).toEqual([
      { node: 'ZR_FLIGHT', text: 'Flights.\n\n## Where from\n\nA table.' },
      { node: cancel, text: 'Ends it.' },
    ]);
  });

  it('is the text alone where there is one node', () => {
    const { nodes, sections } = readDocument('ZR_FLIGHT', `Flights.\n\n${ALONE}`);
    expect(sections).toEqual([{ node: 'ZR_FLIGHT', text: 'Flights.' }]);
    expect(writeDocument(sections, nodes)).toBe('Flights.\n');
  });

  it('comes back as it was, also with lines that look like the address of a node', () => {
    for (const list of [LIST, ALONE]) {
      const { nodes } = readDocument('ZR_FLIGHT', `x\n\n${list}`);
      for (const text of [
        'Plain',
        '## ZR_FLIGHT\n\nis a title',
        '\\## ZR_FLIGHT\n\n\\## Something else\n\n## Something else',
        'See\n## /sap/bc/adt/x\nor\n## zr_flight.anything',
        '<!-- arc1:ktd-meta — read-only context below; SAPWrite ignores it -->\nlast',
      ]) {
        const sections = [{ node: 'ZR_FLIGHT', text }];
        const written = writeDocument(sections, nodes);
        expect(readDocument('ZR_FLIGHT', `${written}\n${list}`).sections).toEqual(sections);
      }
    }
  });

  it('is written with an empty text for a node that loses its own', () => {
    const { nodes } = readDocument('ZR_FLIGHT', LIST);
    expect(writeDocument([{ node: 'ZR_FLIGHT', text: 'Flights.' }], nodes, [cancel])).toBe(
      `## ZR_FLIGHT\n\nFlights.\n\n## ${cancel}\n\n\n`,
    );
  });
});
