import { describe, expect, it } from 'vitest';
import {
  askedOf,
  continuedBy,
  initialState,
  type RunState,
  steeredBy,
  type Template,
} from '../src/index.ts';
import { abapFeature } from './template-fixture.ts';

const at = (stage: string, more: Partial<RunState>): RunState => ({
  ...initialState(abapFeature),
  stage,
  ...more,
});

describe('whose turn it is in a run (D61)', () => {
  it('gives a run to the requirement engineers while it works on the requirement alone', () => {
    expect(steeredBy(abapFeature, 'requirement-review')).toBe('RequirementEngineer');
  });

  it('gives it to the developers from the first stage that leaves the requirement', () => {
    expect(steeredBy(abapFeature, 'design')).toBe('Developer');
    expect(steeredBy(abapFeature, 'implementation')).toBe('Developer');
  });

  it('keeps it with the developers in a later stage that only writes to Cloud ALM', () => {
    // The stage that creates the feature lies behind the design: the run does not go back.
    expect(steeredBy(abapFeature, 'feature')).toBe('Developer');
  });

  it('does not take the review of code for work on the requirement', () => {
    // An agent that reviews, in the backend, without a design: as the review of a requirement
    // is, but what it reads is a pull request.
    const template: Template = {
      ...abapFeature,
      stages: [
        {
          id: 'review',
          steps: [
            {
              id: 'code-review',
              type: 'agent',
              mode: 'review',
              runs: 'backend',
              role: 'roles/code-reviewer.md',
              result: 'code-review',
            },
          ],
        },
      ],
    };
    expect(steeredBy(template, 'review')).toBe('Developer');
  });

  it('gives a run that begins in git to the developers from its first stage', () => {
    const review: Template = {
      ...abapFeature,
      stages: abapFeature.stages.filter((stage) => stage.id !== 'requirement-review'),
    };
    expect(steeredBy(review, review.stages[0]?.id ?? '')).toBe('Developer');
  });

  it('asks nobody while a run works or after it has ended', () => {
    expect(askedOf(abapFeature, at('requirement-review', { waiting: 'step' }))).toBeUndefined();
    expect(
      askedOf(abapFeature, at('design', { waiting: null, end: { reason: 'completed' } })),
    ).toBeUndefined();
  });

  it('asks the requirement engineers for the approval in Cloud ALM', () => {
    expect(askedOf(abapFeature, at('requirement-review', { waiting: 'decision' }))).toBe(
      'RequirementEngineer',
    );
  });

  it('asks the role the template names: to start a stage, to approve a pull request', () => {
    expect(askedOf(abapFeature, at('design', { waiting: 'starter' }))).toBe('Developer');
    expect(askedOf(abapFeature, at('design', { waiting: 'decision' }))).toBe('Reviewer');
  });

  it('asks those who steer the run for a repair, a resume, a commit', () => {
    const failure = { step: 'review', reason: 'The model did not answer.' };
    expect(askedOf(abapFeature, at('requirement-review', { waiting: 'step', failure }))).toBe(
      'RequirementEngineer',
    );
    expect(askedOf(abapFeature, at('requirement-review', { paused: true }))).toBe(
      'RequirementEngineer',
    );
    expect(askedOf(abapFeature, at('implementation', { waiting: 'step', failure }))).toBe(
      'Developer',
    );
    expect(askedOf(abapFeature, at('review', { waiting: 'revision' }))).toBe('Developer');
  });
});

describe('who continues a run without the AI review', () => {
  it('is who approves the pull request at the next gate that has an approval', () => {
    // The stage of the code review decides by its checks; the pull request is approved later.
    expect(continuedBy(abapFeature, 'review')).toBe('Reviewer');
    expect(continuedBy(abapFeature, 'design')).toBe('Reviewer');
  });

  it('is who steers the run where the next approval is given in Cloud ALM, which names no role', () => {
    expect(continuedBy(abapFeature, 'requirement-review')).toBe('RequirementEngineer');
  });

  it('is who steers the run where no approval follows', () => {
    const check: Template = {
      ...abapFeature,
      stages: abapFeature.stages.filter((stage) => stage.id === 'review'),
    };
    expect(continuedBy(check, 'review')).toBe('Developer');
    expect(continuedBy(abapFeature, 'approval')).toBe('Reviewer');
    expect(continuedBy(abapFeature, 'no-such-stage')).toBe('Developer');
  });
});
