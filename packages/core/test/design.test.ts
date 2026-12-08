import { describe, expect, it } from 'vitest';
import { DESIGN_SCHEMA, type Design, readDesign, renderDesign } from '../src/index.ts';

const design = (change: Record<string, unknown> = {}): Design =>
  ({
    summary: 'Two methods on the order class.',
    solution: 'POSITIONS counts the items.\n\nAVERAGE divides the total by it.',
    objects: [
      { type: 'CLAS', name: 'ZCL_ORDER', change: 'changed', purpose: 'Gets the two methods.' },
      { type: 'CLAS', name: 'CL_ABAP_MATH', change: 'used', purpose: 'Rounds | commercially.' },
    ],
    dataModel: 'None.',
    interfaces: 'POSITIONS( items ) returns i.',
    authorisations: 'None. The methods read what they are given.',
    tests: 'ABAP Unit for both methods.',
    alternatives: [{ option: 'A CDS view.', reason: 'The items are not on the database.' }],
    openPoints: ['Whether a discount\ncounts.'],
    assumptions: [],
    ...change,
  }) as Design;
const context = {
  displayId: '3-108',
  title: 'Positions of an order',
  agent: { product: 'Claude API', model: 'claude-opus-5-5' },
  run: '0b0e0d0c-1111-2222-3333-444455556666',
};

describe('the design an agent drafts', () => {
  it('is read when it has every part a design needs', () => {
    expect(readDesign(design())).toEqual({ design: design() });
    expect(DESIGN_SCHEMA.required).toHaveLength(10);
  });

  it('is refused with the place of what is missing or wrong', () => {
    const faults: [Record<string, unknown>, RegExp][] = [
      [{ solution: '' }, /solution is empty/],
      [{ solution: 'x'.repeat(30_001) }, /solution is longer/],
      [{ objects: [{ type: 'CLAS', name: 'Z', change: 'renamed', purpose: 'p' }] }, /none of new/],
      [{ objects: [{ type: 'CLAS', name: 'Z', change: 'new' }] }, /lacks "purpose"/],
      [{ authorisations: undefined }, /authorisations is not a text/],
      [{ alternatives: [{ option: 'x' }] }, /alternatives\[0\] lacks "reason"/],
      [{ openPoints: 'none' }, /openPoints is not a list/],
      [{ extra: true }, /unknown part "extra"/],
    ];
    for (const [change, expected] of faults) {
      const read = readDesign(design(change));
      expect(
        'fault' in read ? read.fault : 'accepted',
        JSON.stringify(change).slice(0, 60),
      ).toMatch(expected);
    }
    const { tests: _tests, ...without } = design();
    expect(readDesign(without)).toEqual({ fault: 'The answer lacks "tests".' });
  });
});

describe('the design file', () => {
  it('has the same parts in the same order for every design', () => {
    const file = renderDesign(design(), context);
    expect(file.split('\n').filter((line) => line.startsWith('#'))).toEqual([
      '# Design for 3-108: Positions of an order',
      '## Summary',
      '## Solution',
      '## Objects',
      '## Data model',
      '## Interfaces',
      '## Authorisations',
      '## Test approach',
      '## Alternatives considered',
      '## Open points',
      '## Assumptions',
    ]);
    expect(file).toContain('Drafted by an AI agent (claude-opus-5-5, Claude API)');
    expect(file).toContain(
      'It becomes the approved design when the pull request with this file is merged.',
    );
    expect(file).toContain('POSITIONS counts the items.\n\nAVERAGE divides the total by it.');
    expect(file.endsWith('## Assumptions\n\nNone.\n')).toBe(true);
  });

  it('keeps a table cell and a list entry on one line, whatever the agent wrote', () => {
    const file = renderDesign(design(), context);
    expect(file).toContain('| CLAS ZCL_ORDER | Changed | Gets the two methods. |');
    expect(file).toContain('| CLAS CL_ABAP_MATH | Used | Rounds \\| commercially. |');
    expect(file).toContain('- Whether a discount counts.');
    expect(file).toContain('- **A CDS view.** The items are not on the database.');
  });

  it('says so when a design names no object and no alternative', () => {
    const file = renderDesign(design({ objects: [], alternatives: [], openPoints: [] }), context);
    expect(file).toContain('## Objects\n\nNone.\n');
    expect(file).toContain('## Alternatives considered\n\nNone.\n');
    expect(file).toContain('## Open points\n\nNone.\n');
  });
});
