import type { Template, TemplateSupport } from '../src/index.ts';

/** The process of the first milestone, as the tests of the core domain use it. */
export const abapFeature: Template = {
  schema: 'ecf/template/v1',
  id: 'abap-feature',
  name: 'ABAP feature process',
  start: { workItem: 'requirement', when: { field: 'approvalState', becomes: 'READY_4_APPR' } },
  stages: [
    {
      id: 'requirement-review',
      steps: [
        {
          id: 'review',
          type: 'agent',
          mode: 'review',
          runs: 'backend',
          role: 'roles/requirement-reviewer.md',
          criteria: 'criteria/requirement.md',
          result: 'requirement-review',
          publish: { store: 'task-comment' },
          limits: { time: '10m', cost: 2 },
        },
      ],
      route: { by: 'review.approach', end: ['standard', 'configuration', 'not-feasible'] },
      gate: {
        approval: {
          channel: 'cloud-alm',
          field: 'approvalState',
          approved: 'APPROVED',
          rejected: 'REJECTED',
        },
        onReject: 'stop',
        timeLimit: '14d',
      },
    },
    {
      id: 'design',
      accountable: { from: 'assignee', role: 'Contributor' },
      steps: [
        {
          id: 'draft',
          type: 'agent',
          mode: 'generate',
          runs: 'runner',
          role: 'roles/architect.md',
          result: 'design',
          artifact: { store: 'git', path: 'docs/design/{workItem.displayId}.md' },
          limits: { time: '30m', cost: 5 },
        },
      ],
      gate: { approval: { channel: 'pull-request', by: 'Approver', count: 1 }, onReject: 'stop' },
    },
    {
      id: 'feature',
      steps: [{ id: 'create-feature', type: 'cloud-alm', action: 'create-feature' }],
    },
    {
      id: 'implementation',
      accountable: { from: 'assignee', role: 'Contributor' },
      maxRounds: 3,
      steps: [
        {
          id: 'generate',
          type: 'agent',
          mode: 'generate',
          runs: 'runner',
          role: 'roles/developer.md',
          result: 'code',
          limits: { time: '45m', cost: 10 },
        },
        { id: 'offline', type: 'check', checks: ['abaplint', 'unit-tests'], target: 'offline' },
      ],
      gate: { onReject: { returnTo: 'implementation' } },
    },
    {
      id: 'review',
      steps: [
        {
          id: 'code-review',
          type: 'agent',
          mode: 'review',
          runs: 'runner',
          role: 'roles/reviewer.md',
          result: 'code-review',
          limits: { time: '20m', cost: 3 },
        },
      ],
      gate: { onReject: { returnTo: 'implementation' } },
    },
    {
      id: 'system-check',
      steps: [
        {
          id: 'system',
          type: 'check',
          checks: ['syntax', 'atc', 'abap-unit'],
          target: 'development',
          unapproved: 'allow',
          workItemStatus: ['CIPREQUINP'],
        },
      ],
      gate: { onReject: { returnTo: 'implementation' } },
    },
    { id: 'approval', gate: { approval: { channel: 'pull-request', by: 'Approver' } } },
  ],
};

/** An installation that can run every step and knows the results the fixture names. */
export const fullSupport: TemplateSupport = {
  stepProblems: () => [],
  results: {
    design: { outputs: {} },
    code: { outputs: {} },
    'code-review': { outputs: {}, checks: true },
  },
};

/** A copy of the fixture with one change, for tests that break one rule. */
export function changed(change: (template: Mutable<Template>) => void): Template {
  const copy = structuredClone(abapFeature) as Mutable<Template>;
  change(copy);
  return copy;
}

type Mutable<T> = T extends readonly (infer E)[]
  ? Mutable<E>[]
  : T extends object
    ? { -readonly [K in keyof T]: Mutable<T[K]> }
    : T;
