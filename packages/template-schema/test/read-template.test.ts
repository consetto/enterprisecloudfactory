import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ROLE_NAMES, TEMPLATE_SCHEMA, validateTemplate, WORK_ITEM_OBJECTS } from '@ecf/core';
import { describe, expect, it } from 'vitest';
import { MAX_TEMPLATE_BYTES, readTemplate, TEMPLATE_JSON_SCHEMA } from '../src/index.ts';

const FIXTURES = join(import.meta.dirname, '..', '..', '..', 'test', 'fixtures', 'templates');
const standard = readFileSync(join(FIXTURES, 'abap-feature', 'template.yaml'), 'utf8');

const MINIMAL = `schema: ecf/template/v1
id: approval-only
name: Approval only
start:
  workItem: requirement
  when: { field: approvalState, becomes: READY_4_APPR }
stages:
  - id: approval
    gate:
      approval: { channel: cloud-alm, field: approvalState, approved: APPROVED }
`;

/** The minimal template with one line replaced or added. */
const withLine = (from: string, to: string) => {
  expect(MINIMAL).toContain(from);
  return MINIMAL.replace(from, to);
};

const problemsOf = (text: string) =>
  readTemplate(text).problems.map(({ message, line }) => `${line ?? '?'}: ${message}`);

describe('reading a template file', () => {
  it('reads the process of the first milestone, and the core domain accepts it', () => {
    const read = readTemplate(standard);
    expect(read.problems).toEqual([]);
    expect(read.template?.stages.map((stage) => stage.id)).toEqual([
      'requirement-review',
      'design',
      'feature',
      'implementation',
      'review',
      'system-check',
      'approval',
    ]);
    const checked = validateTemplate(read.template as NonNullable<typeof read.template>, {
      stepProblems: () => [],
      results: {
        design: { outputs: {} },
        code: { outputs: {} },
        'code-review': { outputs: {}, checks: true },
      },
    });
    expect(checked.problems).toEqual([]);
  });

  it('reads the smallest template', () => {
    const { template, problems } = readTemplate(MINIMAL);
    expect(problems).toEqual([]);
    expect(template).toEqual({
      schema: 'ecf/template/v1',
      id: 'approval-only',
      name: 'Approval only',
      start: { workItem: 'requirement', when: { field: 'approvalState', becomes: 'READY_4_APPR' } },
      stages: [
        {
          id: 'approval',
          gate: {
            approval: { channel: 'cloud-alm', field: 'approvalState', approved: 'APPROVED' },
          },
        },
      ],
    });
  });

  it('reads what a whole run may cost, and refuses a limit that is none', () => {
    const withLimit = (limits: string) => MINIMAL.replace(/^start:/m, `${limits}\nstart:`);
    expect(readTemplate(withLimit('limits: { cost: 25.00 }')).template?.limits).toEqual({
      cost: 25,
    });
    for (const limits of [
      'limits: { cost: 0 }',
      'limits: { cost: -3 }',
      'limits: { cost: plenty }',
      'limits: {}',
      'limits: { cost: 5, time: 1h }',
    ]) {
      const read = readTemplate(withLimit(limits));
      expect(read.problems.length, limits).toBeGreaterThan(0);
      expect(read.template, limits).toBeUndefined();
    }
  });

  it('tells the line of a place in the file', () => {
    const read = readTemplate(standard);
    const line = read.locate(['stages', 1, 'steps', 0, 'role']);
    expect(standard.split('\n')[(line as number) - 1]).toContain('role: roles/architect.md');
    // A place that is not in the file is at the nearest place above it that is.
    const stage = read.locate(['stages', 2, 'gate', 'approval']);
    expect(standard.split('\n')[(stage as number) - 1]).toContain('- id: feature');
  });

  describe('in strict YAML', () => {
    it('refuses a key that occurs twice', () => {
      expect(problemsOf(`${MINIMAL}name: Another name\n`)).toEqual([
        '11: This is not the YAML a template is written in: Map keys must be unique',
      ]);
    });

    it('refuses anchors and aliases', () => {
      const text = MINIMAL.replace('id: approval\n', 'id: &stage approval\n').concat(
        '  - id: *stage\n    gate: { onReject: stop }\n',
      );
      expect(problemsOf(text)).toEqual([
        '8: Anchors (&name) are not allowed in a template.',
        '11: Aliases (*name) are not allowed in a template.',
      ]);
    });

    it('refuses tags', () => {
      expect(problemsOf(withLine('name: Approval only', 'name: !!str Approval only'))).toEqual([
        '3: Tags (tag:yaml.org,2002:str) are not allowed in a template.',
      ]);
      expect(problemsOf(withLine('name: Approval only', 'name: !env NAME'))[0]).toMatch(
        /^3: This is not the YAML a template is written in: Unresolved tag: !env/,
      );
    });

    it('refuses several documents in one file', () => {
      expect(problemsOf(`${MINIMAL}---\n${MINIMAL}`)[0]).toMatch(
        /This is not the YAML a template is written in/,
      );
    });

    it('refuses text that is no YAML', () => {
      expect(problemsOf('stages: [unclosed')[0]).toMatch(/^1: This is not the YAML/);
    });

    it('refuses a file that is too large to be a template', () => {
      const text = `${MINIMAL}# ${'x'.repeat(MAX_TEMPLATE_BYTES)}\n`;
      expect(problemsOf(text)).toEqual(['?: The file is larger than 262144 bytes.']);
    });

    it('takes yes and no for text, as YAML 1.2 does', () => {
      const { template } = readTemplate(withLine('name: Approval only', 'name: yes'));
      expect(template?.name).toBe('yes');
    });
  });

  describe('against the schema', () => {
    it('refuses an unknown key and says where it is', () => {
      expect(problemsOf(withLine('name: Approval only', 'name: Approval only\nowner: me'))).toEqual(
        ['4: Unknown key "owner".'],
      );
      expect(
        problemsOf(withLine('  - id: approval', '  - id: approval\n    script: rm -rf /')),
      ).toEqual(['9: Unknown key "script".']);
    });

    it('refuses a missing key', () => {
      expect(problemsOf(MINIMAL.replace('name: Approval only\n', ''))).toEqual([
        '1: "name" is missing.',
      ]);
      expect(problemsOf(withLine(', approved: APPROVED', ''))).toEqual([
        '10: "approved" is missing.',
      ]);
    });

    it('refuses another version of the format', () => {
      expect(problemsOf(withLine('schema: ecf/template/v1', 'schema: ecf/template/v2'))).toEqual([
        '1: Must be "ecf/template/v1".',
      ]);
    });

    it('refuses names that are not lower case with hyphens', () => {
      for (const id of ['Approval', 'approval_only', '-approval', 'approval-', '1st', 'a--b']) {
        expect(problemsOf(withLine('id: approval-only', `id: ${id}`)), id).toEqual([
          '2: Has a form that is not allowed here.',
        ]);
      }
    });

    it('refuses a work item that cannot drive a run', () => {
      expect(problemsOf(withLine('workItem: requirement', 'workItem: document'))).toEqual([
        '5: Must be one of "requirement", "feature".',
      ]);
    });

    it('refuses a template without stages', () => {
      const text = MINIMAL.slice(0, MINIMAL.indexOf('stages:')).concat('stages: []\n');
      expect(problemsOf(text)).toEqual(['7: must NOT have fewer than 1 items.']);
    });

    it('refuses a step of a type that does not exist: no scripts (TPL-06)', () => {
      const text = `${MINIMAL}    steps:\n      - id: run\n        type: script\n        run: echo hello\n`;
      expect(problemsOf(text)).toEqual([
        '13: Must be one of "agent", "check", "pipeline", "cloud-alm", "notification".',
      ]);
    });

    it('checks a step against the keys of its own type only', () => {
      const text = `${MINIMAL}    steps:\n      - id: create\n        type: cloud-alm\n        action: create-feature\n        mode: review\n`;
      expect(problemsOf(text)).toEqual(['15: Unknown key "mode".']);
      const agent = `${MINIMAL}    steps:\n      - id: review\n        type: agent\n        mode: review\n`;
      expect(problemsOf(agent)).toEqual([
        '12: "runs" is missing.',
        '12: "role" is missing.',
        '12: "result" is missing.',
      ]);
    });

    it('checks an approval against the keys of its channel only', () => {
      expect(
        problemsOf(
          withLine(
            '{ channel: cloud-alm, field: approvalState, approved: APPROVED }',
            '{ channel: pull-request, field: approvalState, by: Reviewer }',
          ),
        ),
      ).toEqual(['10: Unknown key "field".']);
      expect(problemsOf(withLine('channel: cloud-alm', 'channel: email'))).toEqual([
        '10: Must be one of "cloud-alm", "pull-request".',
      ]);
    });

    it('refuses limits and rounds outside their range', () => {
      const text = `${MINIMAL}    maxRounds: 0\n    steps:\n      - id: create\n        type: cloud-alm\n        action: create-feature\n        limits: { cost: 0, time: 1 week }\n`;
      expect(problemsOf(text)).toEqual([
        '11: must be >= 1.',
        '16: Has a form that is not allowed here.',
        '16: must be > 0.',
      ]);
    });

    it('lets a step read the SAP system, and nothing more than read (D44)', () => {
      const step = (line: string, limits = 'limits: { time: 10m, cost: 1.00, turns: 5 }') =>
        `${MINIMAL}    steps:\n      - id: review\n        type: agent\n        mode: review\n        runs: backend\n        role: roles/r.md\n        result: requirement-review\n        ${line}\n        ${limits}\n`;
      expect(problemsOf(step('sapSystem: read'))).toEqual([]);
      expect(problemsOf(step('sapSystem: write'))).toEqual(['18: Must be "read".']);
      expect(
        problemsOf(step('sapSystem: read', 'limits: { time: 10m, cost: 1.00, turns: 0 }')),
      ).toEqual(['19: must be >= 1.']);
    });

    it('lets a review say what happens when every model declines it', () => {
      const step = (line: string) =>
        `${MINIMAL}    steps:\n      - id: review\n        type: agent\n        mode: review\n        runs: backend\n        role: roles/r.md\n        result: requirement-review\n        ${line}\n        limits: { time: 10m, cost: 1.00 }\n`;
      expect(problemsOf(step('declined: fail'))).toEqual([]);
      expect(problemsOf(step('declined: person'))).toEqual([]);
      expect(problemsOf(step('declined: skip'))).toEqual(['18: Must be one of "person", "fail".']);
    });

    it('takes a second result on a route, in the same form', () => {
      const route = (and: string) =>
        `${MINIMAL}    route:\n      by: review.approach\n      end: [standard]\n      and: ${and}\n`;
      expect(problemsOf(route('{ by: review.verdict, in: [ready] }'))).toEqual([]);
      expect(problemsOf(route('{ by: review.verdict }'))).toEqual(['14: "in" is missing.']);
      expect(problemsOf(route('{ by: review.verdict, in: [ready], or: x }'))).toEqual([
        '14: Unknown key "or".',
      ]);
    });

    it('refuses a way out of a rejected stage that is none', () => {
      expect(problemsOf(withLine('    gate:', '    gate:\n      onReject: retry'))).toEqual([
        '10: Must be "stop", or returnTo with the name of a stage.',
      ]);
    });

    it('takes a way of its own for a review that asks for changes, with the stage it returns to', () => {
      const gate = (line: string) => problemsOf(withLine('    gate:', `    gate:\n      ${line}`));
      // The form. What it needs beside that, a pull request to ask in, the core domain says.
      expect(gate('onChangeRequest: { returnTo: approval }')).toEqual([]);
      expect(gate('onChangeRequest: stop')).toEqual(['10: Must be object.']);
      expect(gate('onChangeRequest: { returnTo: approval, after: commit }')).toEqual([
        '10: Unknown key "after".',
      ]);
    });
  });
});

describe('a code review in a template (D48)', () => {
  const delivered = readFileSync(
    join(FIXTURES, '..', '..', '..', 'templates', 'code-review', 'template.yaml'),
    'utf8',
  );
  const withStep = (from: string, to: string) => {
    expect(delivered).toContain(from);
    return delivered.replace(from, to);
  };

  it('is read as it is delivered', () => {
    const read = readTemplate(delivered);
    expect(read.problems).toEqual([]);
    expect(read.template?.stages[0]).toMatchObject({
      id: 'review',
      steps: [
        {
          result: 'code-review',
          blocking: ['error'],
          publish: { store: 'pull-request', as: ['check', 'comment'] },
        },
      ],
      gate: { onReject: { returnTo: 'review', after: 'commit' } },
    });
  });

  it('can advise, name documents of Cloud ALM and a design, and show itself as it likes', () => {
    const text = withStep('blocking: [error]', 'blocking: []')
      .replace(
        '        sapSystem: read',
        '        documents: ["0a1b2c3d-0000-4000-8000-00000000000a"]\n        design: "docs/design/{workItem.displayId}.md"\n        sapSystem: read',
      )
      .replace('as: [check, comment]', 'as: [comment]');
    expect(readTemplate(text).problems).toEqual([]);
  });

  it('refuses what the format does not know', () => {
    const messages = (text: string) => readTemplate(text).problems.map(({ message }) => message);
    expect(messages(withStep('blocking: [error]', 'blocking: [high]'))).toEqual([
      'Must be one of "error", "warning", "info".',
    ]);
    expect(messages(withStep('as: [check, comment]', 'as: [review]'))).toEqual([
      'This is none of the forms allowed here.',
    ]);
    expect(messages(withStep('as: [check, comment]', 'as: []'))).toEqual([
      'This is none of the forms allowed here.',
    ]);
    expect(
      messages(
        withStep('        sapSystem: read', '        documents: [7-18]\n        sapSystem: read'),
      ),
    ).toEqual(['Has a form that is not allowed here.']);
    expect(messages(withStep('after: commit', 'after: approval'))).toEqual([
      'Must be "stop", or returnTo with the name of a stage.',
    ]);
  });
});

describe('the published schema', () => {
  const defs = (TEMPLATE_JSON_SCHEMA as { $defs: Record<string, Record<string, unknown>> }).$defs;
  const root = TEMPLATE_JSON_SCHEMA as { properties: Record<string, Record<string, unknown>> };

  it('names the version of the format the core domain reads', () => {
    expect(root.properties.schema?.const).toBe(TEMPLATE_SCHEMA);
  });

  it('knows the roles of the core domain, and no others', () => {
    expect(defs.role?.enum).toEqual(ROLE_NAMES);
  });

  it('knows the work items the core domain can start a run for', () => {
    const start = defs.start as { properties: { workItem: { enum: string[] } } };
    expect(start.properties.workItem.enum).toEqual([...WORK_ITEM_OBJECTS]);
  });

  it('allows no key it does not name, anywhere', () => {
    const open: string[] = [];
    const walk = (node: unknown, where: string) => {
      if (typeof node !== 'object' || node === null) return;
      const schema = node as Record<string, unknown>;
      const describesObject = schema.type === 'object' || 'properties' in schema;
      // The base of a choice names the key that chooses; its branches close it.
      const isBase = Array.isArray(schema.allOf);
      const isCondition = where.endsWith('/if');
      if (describesObject && !isBase && !isCondition && schema.additionalProperties === undefined) {
        open.push(where);
      }
      for (const [key, value] of Object.entries(schema)) walk(value, `${where}/${key}`);
    };
    walk(TEMPLATE_JSON_SCHEMA, '#');
    expect(open).toEqual([]);
  });
});
