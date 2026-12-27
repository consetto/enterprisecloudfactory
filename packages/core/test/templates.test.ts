import { describe, expect, it } from 'vitest';
import {
  type AgentStep,
  type CheckStep,
  continuesWithoutReview,
  durationMs,
  executorKey,
  type Step,
  stepTimeLimitMs,
  type Template,
  validateTemplate,
} from '../src/index.ts';
import { abapFeature, changed, fullSupport } from './template-fixture.ts';

/** A step of a template under test, open for any change. */
function stepAt(template: { stages: { steps?: unknown[] }[] }, stage: number, index: number) {
  const step = template.stages[stage]?.steps?.[index];
  if (!step) throw new Error(`stage ${stage} has no step ${index}`);
  return step as Record<string, unknown>;
}

const messages = (template: Template, support = fullSupport) =>
  validateTemplate(template, support).problems.map((problem) => problem.message);

describe('durations', () => {
  it('reads a number with a unit', () => {
    expect(durationMs('30s')).toBe(30_000);
    expect(durationMs('10m')).toBe(600_000);
    expect(durationMs('4h')).toBe(14_400_000);
    expect(durationMs('14d')).toBe(1_209_600_000);
  });

  it('reads nothing else', () => {
    for (const text of ['', '10', 'm', '0m', '01m', '1.5h', '10 m', '10M', '-1h', '1w', '10mm']) {
      expect(durationMs(text), text).toBeUndefined();
    }
  });
});

describe('a step', () => {
  it('has the time limit the template gives it, or half an hour', () => {
    const [review] = abapFeature.stages[0]?.steps ?? [];
    expect(stepTimeLimitMs(review as AgentStep)).toBe(600_000);
    const system = abapFeature.stages[5]?.steps?.[0] as CheckStep;
    expect(stepTimeLimitMs(system)).toBe(1_800_000);
  });

  it('is run by the executor of its type, and an agent by the one for its place', () => {
    const keys = abapFeature.stages.flatMap((stage) => (stage.steps ?? []).map(executorKey));
    expect(keys).toEqual([
      'agent:backend',
      'agent:runner',
      'cloud-alm',
      'agent:runner',
      'check',
      'agent:runner',
      'check',
    ]);
  });
});

describe('validating a template', () => {
  it('accepts the process of the first milestone', () => {
    const { problems, notices } = validateTemplate(abapFeature, fullSupport);
    expect(problems).toEqual([]);
    // D34: said out loud wherever the template is activated or runs.
    expect(notices).toEqual([
      'Stage "system-check" writes code into the development system that no person has approved (step "system").',
    ]);
  });

  it('says where a problem is', () => {
    const template = changed((t) => {
      (t.stages[1]?.steps?.[0] as AgentStep & { result: string }).result = 'nothing';
    });
    expect(validateTemplate(template, fullSupport).problems).toEqual([
      {
        path: ['stages', 1, 'steps', 0, 'result'],
        message:
          'No result definition is called "nothing". Known: "requirement-review", "code-review", "transport-review", "design", "code-change" and "code".',
      },
    ]);
  });

  it('refuses a start on a field the work item does not have', () => {
    const template = changed((t) => {
      t.start = { workItem: 'feature', when: { field: 'approvalState', becomes: 'X' } };
      // The approval in Cloud ALM of the first stage would be wrong for a feature as well.
      delete t.stages[0]?.gate;
    });
    expect(messages(template)).toEqual([
      'A feature has no field "approvalState" that can start a run. Possible: "status" and "tags".',
    ]);
  });

  it('refuses two stages or two steps of the same name', () => {
    const template = changed((t) => {
      (t.stages[2] as { id: string }).id = 'design';
      (t.stages[4]?.steps?.[0] as { id: string }).id = 'generate';
    });
    expect(messages(template)).toEqual([
      'Two stages are called "design".',
      'Two steps are called "generate". Step names are unique in a template.',
    ]);
  });

  it('refuses a stage that does nothing', () => {
    const template = changed((t) => {
      t.stages.push({ id: 'idle' }, { id: 'idle-too', gate: { onReject: 'stop' } });
    });
    expect(messages(template)).toEqual([
      'Stage "idle" has neither a step nor an approval.',
      'Stage "idle-too" has neither a step nor an approval.',
    ]);
  });

  it('wants an accountable person where an agent generates (RUN-11, GOV-04)', () => {
    const template = changed((t) => {
      delete t.stages[1]?.accountable;
    });
    expect(messages(template)).toEqual([
      'Stage "design" has an agent that generates, so it must say who answers for the result: accountable, with the role that may start it.',
    ]);
  });

  it('wants limits for time and cost on every agent step (AI-11)', () => {
    const template = changed((t) => {
      (t.stages[0]?.steps?.[0] as { limits?: object }).limits = { time: '10m' };
      delete stepAt(t, 4, 0).limits;
    });
    expect(messages(template)).toEqual([
      'Agent step "review" needs a limit for time and for cost.',
      'Agent step "code-review" needs a limit for time and for cost.',
    ]);
  });

  it('refuses a cost limit for the run that an agent step of the template alone is over (AI-11)', () => {
    // The first step of the template may cost 2.00.
    expect(messages({ ...abapFeature, limits: { cost: 30 } })).toEqual([]);
    expect(
      messages({ ...abapFeature, limits: { cost: 2 } }).filter((m) => /"review"/.test(m)),
    ).toEqual([]);
    const problems = validateTemplate(
      { ...abapFeature, limits: { cost: 1.5 } },
      fullSupport,
    ).problems;
    expect(problems.length).toBeGreaterThan(0);
    expect(problems[0]).toEqual({
      path: ['stages', 0, 'steps', 0, 'limits', 'cost'],
      message:
        'Step "review" may cost 2.00 US dollars, and a whole run 1.50: the step could never start.',
    });
  });

  it('takes a check of transport requests only in a template that starts with a feature, and without what steers a deployment (COD-18)', () => {
    const check = {
      id: 'transports',
      type: 'check',
      target: 'transports',
      checks: ['syntax', 'atc'],
      limits: { time: '30m' },
    } as CheckStep;
    const forFeature: Template = {
      schema: 'ecf/template/v1',
      id: 'feature-check',
      name: 'Feature check',
      start: { workItem: 'feature', when: { field: 'status', becomes: 'SUCCESSFULLY_TESTED' } },
      stages: [{ id: 'check', steps: [check], gate: { onReject: 'stop' } }],
    };
    expect(messages(forFeature)).toEqual([]);
    expect(
      messages({
        ...forFeature,
        start: { workItem: 'requirement', when: { field: 'status', becomes: 'X' } },
      }),
    ).toEqual([
      'Step "transports" checks the transport requests of a feature, and the template starts with a requirement.',
    ]);
    expect(
      messages({
        ...forFeature,
        stages: [
          {
            id: 'check',
            steps: [{ ...check, transport: 'ecf', workItemStatus: ['X'], unapproved: 'allow' }],
            gate: { onReject: 'stop' },
          },
        ],
      }),
    ).toEqual([
      'Step "transports" brings nothing into a system: "unapproved" is for a check that deploys.',
      'Step "transports" brings nothing into a system: "workItemStatus" is for a check that deploys.',
      'Step "transports" brings nothing into a system: "transport" is for a check that deploys.',
    ]);
  });

  it('takes the comparison with git as a step of its own, after a check of the transport requests, with what happens to code not in git (COD-18)', () => {
    const check = {
      id: 'transports',
      type: 'check',
      target: 'transports',
      checks: ['syntax', 'atc'],
      limits: { time: '30m' },
    } as CheckStep;
    const git = {
      id: 'git',
      type: 'check',
      target: 'transports',
      checks: ['git'],
      notInGit: 'pull-request',
      limits: { time: '20m' },
    } as CheckStep;
    const withSteps = (...steps: CheckStep[]): Template => ({
      schema: 'ecf/template/v1',
      id: 'feature-check',
      name: 'Feature check',
      start: { workItem: 'feature', when: { field: 'status', becomes: 'SUCCESSFULLY_TESTED' } },
      stages: [{ id: 'check', steps, gate: { onReject: 'stop' } }],
    });
    expect(messages(withSteps(check, git))).toEqual([]);
    expect(messages(withSteps(check, { ...git, notInGit: 'fail' }))).toEqual([]);
    // It reads what the check before it found.
    expect(messages(withSteps(git))).toEqual([
      'Step "git" compares what the transport requests hold with git: a check of the transport requests comes before it in the stage, which reads them.',
    ]);
    const { notInGit: _, ...silent } = git;
    expect(messages(withSteps(check, silent as CheckStep))).toEqual([
      'Step "git" compares with git and does not say what happens to code that is not in git: notInGit is "fail" or "pull-request".',
    ]);
    expect(messages(withSteps(check, { ...git, checks: ['git', 'atc'] }))).toEqual([
      'Step "git" compares with git and runs other checks: the check "git" stands alone in a step, after the checks of the system.',
    ]);
    expect(messages(withSteps({ ...check, notInGit: 'fail' }))).toEqual([
      'Step "transports" does not compare with git; notInGit is for the check "git" of what transport requests hold.',
    ]);
    // How the result shows on the feature is said at the step that reads the requests.
    expect(messages(withSteps({ ...check, mark: 'link' }, git))).toEqual([]);
    expect(messages(withSteps(check, { ...git, mark: 'link' }))).toEqual([
      'Step "git" does not check the transport requests of a feature; mark is for the step that does, and says how the result of the run is shown on the feature.',
    ]);
  });

  it('wants a limit for turns only where an agent may look things up (D44)', () => {
    const withTurns = changed((t) => {
      (t.stages[0]?.steps?.[0] as { limits: object }).limits = { time: '10m', cost: 2, turns: 5 };
    });
    expect(messages(withTurns)).toEqual([
      'Step "review" has no tools, so it takes one request and needs no limit for turns.',
    ]);
    const allowed = changed((t) => {
      const step = t.stages[0]?.steps?.[0] as { limits: object; sapSystem?: string };
      step.limits = { time: '10m', cost: 2, turns: 5 };
      step.sapSystem = 'read';
    });
    expect(messages(allowed)).toEqual([]);
  });

  it('lets a template say what happens to a declined review, of a review only', () => {
    for (const declined of ['person', 'fail']) {
      const review = changed((t) => {
        stepAt(t, 0, 0).declined = declined;
        stepAt(t, 4, 0).declined = declined;
      });
      expect(messages(review)).toEqual([]);
    }
    const stepOf = (stage: number, index: number) =>
      abapFeature.stages[stage]?.steps?.[index] as Step;
    expect(continuesWithoutReview(stepOf(0, 0))).toBe(true);
    expect(continuesWithoutReview({ ...stepOf(0, 0), declined: 'fail' } as Step)).toBe(false);
    // Neither a design nor code is a review: no person's note stands in for them.
    expect(continuesWithoutReview(stepOf(1, 0))).toBe(false);
    expect(continuesWithoutReview(stepOf(3, 1))).toBe(false);
    const design = changed((t) => {
      stepAt(t, 1, 0).declined = 'person';
    });
    expect(validateTemplate(design, fullSupport).problems).toEqual([
      {
        path: ['stages', 1, 'steps', 0, 'declined'],
        message:
          'Step "draft" is no review of a requirement, of code or of a feature: only for such a review can a template say what happens when every model declines it.',
      },
    ]);
  });

  it('lets only an agent in the runner run commands', () => {
    const inBackend = changed((t) => {
      stepAt(t, 0, 0).commands = ['npm test'];
    });
    expect(validateTemplate(inBackend, fullSupport).problems).toEqual([
      {
        path: ['stages', 0, 'steps', 0, 'commands'],
        message: 'Step "review" runs in the backend, where an agent runs no commands.',
      },
    ]);
    const inRunner = changed((t) => {
      stepAt(t, 3, 0).commands = ['npm test'];
    });
    expect(messages(inRunner)).toEqual([]);
  });

  it('takes what steers a check only where that check runs: restore in a sandbox, notRun without a system', () => {
    const offline = changed((t) => {
      Object.assign(stepAt(t, 3, 1), { restore: 'keep', notRun: 'block' });
    });
    expect(validateTemplate(offline, fullSupport).problems).toEqual([
      {
        path: ['stages', 3, 'steps', 1, 'restore'],
        message:
          'Step "offline" does not check in a sandbox; restore is for checks in a sandbox, which ECF restores after each check.',
      },
    ]);
    const development = changed((t) => {
      Object.assign(stepAt(t, 5, 0), { restore: 'keep', notRun: 'block' });
    });
    expect(messages(development)).toEqual([
      'Step "system" does not check in a sandbox; restore is for checks in a sandbox, which ECF restores after each check.',
      'Step "system" checks in a system, where a check that did not run always stops the stage; notRun is for checks without a system.',
    ]);
    const sandbox = changed((t) => {
      Object.assign(stepAt(t, 5, 0), { target: 'sandbox', restore: 'keep' });
      delete stepAt(t, 5, 0).unapproved;
      delete stepAt(t, 5, 0).workItemStatus;
    });
    expect(messages(sandbox)).toEqual([]);
  });

  it('refuses durations it cannot read', () => {
    const template = changed((t) => {
      (t.stages[2]?.steps?.[0] as { limits?: object }).limits = { time: '2 hours' };
      (t.stages[0]?.gate as { timeLimit: string }).timeLimit = 'two weeks';
    });
    expect(messages(template)).toEqual([
      '"two weeks" is not a duration such as 10m, 4h or 14d.',
      '"2 hours" is not a duration such as 10m, 4h or 14d.',
    ]);
  });

  it('refuses a step that may take longer than a step can be watched for', () => {
    // 25 days no longer fit the whole number a limit is kept as, nor a timer.
    const template = changed((t) => {
      const step = t.stages[2]?.steps?.[0] as { id: string; limits?: object };
      step.limits = { ...step.limits, time: '25d' };
    });
    const id = abapFeature.stages[2]?.steps?.[0]?.id;
    expect(messages(template)).toEqual([
      `Step "${id}" may take 25d, and a step may take 14 days at most. A wait for people is a gate with a time limit.`,
    ]);
    // What the bound allows is taken, and a gate may wait as long as its template says.
    const allowed = changed((t) => {
      const step = t.stages[2]?.steps?.[0] as { limits?: object };
      step.limits = { ...step.limits, time: '14d' };
      (t.stages[0]?.gate as { timeLimit: string }).timeLimit = '90d';
    });
    expect(messages(allowed)).toEqual([]);
  });

  it('refuses a time limit on a gate nobody decides at', () => {
    const template = changed((t) => {
      (t.stages[4]?.gate as { timeLimit?: string }).timeLimit = '2d';
    });
    expect(messages(template)).toEqual(['A time limit needs an approval to wait for.']);
  });

  it('keeps files inside the folder of the template', () => {
    for (const path of [
      '../secrets.md',
      '/etc/passwd',
      'roles/../../x.md',
      'roles\\x.md',
      './x.md',
    ]) {
      const template = changed((t) => {
        (t.stages[0]?.steps?.[0] as { role: string }).role = path;
      });
      expect(messages(template), path).toEqual([
        `"${path}" is not a path inside the template's folder.`,
      ]);
    }
  });

  it('refuses a file that is not there', () => {
    const support = {
      ...fullSupport,
      fileExists: (path: string) => path !== 'criteria/requirement.md',
    };
    expect(messages(abapFeature, support)).toEqual([
      'The file "criteria/requirement.md" is missing next to the template.',
    ]);
  });

  it('keeps an artifact inside the repository and knows its placeholders', () => {
    const withPath = (path: string) =>
      changed((t) => {
        stepAt(t, 1, 0).artifact = { store: 'git', path };
      });
    expect(messages(withPath('docs/{workItem.title}.md'))).toEqual([
      'Unknown placeholder "workItem.title". Possible: "{workItem.displayId}", "{workItem.id}" and "{run.id}".',
    ]);
    expect(messages(withPath('../{run.id}.md'))).toEqual([
      '"../{run.id}.md" is not a path inside the repository.',
    ]);
    expect(messages(withPath('docs/{run.id}/{workItem.id}.md'))).toEqual([]);
  });

  it('lets a step that writes a file to git run in the backend, as the design draft does', () => {
    // The backend reads the repository and the SAP system; ECF commits the file (point 71).
    const template = changed((t) => {
      (t.stages[1]?.steps?.[0] as { runs: string }).runs = 'backend';
    });
    expect(messages(template)).toEqual([]);
  });

  describe('routing', () => {
    const withRoute = (by: string, end: string[]) =>
      changed((t) => {
        (t.stages[0] as { route: object }).route = { by, end };
      });

    it('routes by a result of a step of the same stage', () => {
      expect(messages(withRoute('draft.approach', ['standard']))).toEqual([
        '"draft.approach" must name a step of stage "requirement-review" and one of its results, as in "review.approach".',
      ]);
    });

    it('routes by a result with a fixed list of values', () => {
      expect(messages(withRoute('review.findings', ['standard']))).toEqual([
        'Step "review" has no result "findings" with a fixed list of values to route by.',
      ]);
    });

    it('knows the values the result can have', () => {
      expect(messages(withRoute('review.approach', ['standard', 'customizing', 'none']))).toEqual([
        '"review.approach" is never "customizing" or "none". Possible: "standard", "configuration", "extension", "development" and "not-feasible".',
      ]);
      expect(messages(withRoute('review.approach', ['standard', 'standard']))).toEqual([
        'A value is listed twice.',
      ]);
    });

    it('checks a second result the same way', () => {
      const withAnd = (by: string, values: string[]) =>
        changed((t) => {
          (t.stages[0] as { route: object }).route = {
            by: 'review.approach',
            end: ['standard'],
            and: { by, in: values },
          };
        });
      expect(messages(withAnd('review.verdict', ['ready']))).toEqual([]);
      expect(messages(withAnd('review.verdict', ['approved']))).toEqual([
        '"review.verdict" is never "approved". Possible: "ready", "needs-clarification" and "not-feasible".',
      ]);
      expect(messages(withAnd('draft.verdict', ['ready']))).toEqual([
        '"draft.verdict" must name a step of stage "requirement-review" and one of its results, as in "review.approach".',
      ]);
    });

    it('knows that later stages stay reachable when a second result can keep the run going', () => {
      const all = ['standard', 'configuration', 'extension', 'development', 'not-feasible'];
      const template = changed((t) => {
        (t.stages[0] as { route: object }).route = {
          by: 'review.approach',
          end: all,
          and: { by: 'review.verdict', in: ['ready'] },
        };
      });
      expect(messages(template)).toEqual([]);
    });

    it('finds the stages no run can reach (TPL-14)', () => {
      const all = ['standard', 'configuration', 'extension', 'development', 'not-feasible'];
      expect(messages(withRoute('review.approach', all)).slice(0, 2)).toEqual([
        'Stage "design" is never reached: every run ends in stage "requirement-review".',
        'Stage "feature" is never reached: every run ends in stage "requirement-review".',
      ]);
    });
  });

  describe('rework', () => {
    it('may send a stage back for a review that asks for changes, where a pull request decides', () => {
      const design = (gate: object, more: object = {}) =>
        changed((t) => {
          Object.assign(t.stages[1] as object, more, {
            gate: { ...(t.stages[1] as { gate: object }).gate, ...gate },
          });
        });
      // The design is reworked, as often as the stage may be entered.
      expect(
        messages(design({ onChangeRequest: { returnTo: 'design' } }, { maxRounds: 3 })),
      ).toEqual([]);
      expect(messages(design({ onChangeRequest: { returnTo: 'drafting' } }))).toEqual([
        'No stage is called "drafting".',
      ]);
      expect(messages(design({ onChangeRequest: { returnTo: 'review' } }))).toEqual([
        'A rejected stage returns to itself or to an earlier stage. "review" comes later.',
      ]);
      // In Cloud ALM nobody asks for changes: there is approved and rejected.
      const inCloudAlm = changed((t) => {
        const gate = (t.stages[0] as { gate: object }).gate;
        (t.stages[0] as { gate: object }).gate = {
          ...gate,
          onChangeRequest: { returnTo: 'requirement-review' },
        };
      });
      expect(messages(inCloudAlm)).toEqual([
        'Changes are asked for in a pull request: onChangeRequest needs an approval with the channel pull-request.',
      ]);
    });

    it('returns to a stage that exists, and not forward', () => {
      const unknown = changed((t) => {
        (t.stages[4] as { gate: object }).gate = { onReject: { returnTo: 'coding' } };
      });
      expect(messages(unknown)).toEqual(['No stage is called "coding".']);
      const forward = changed((t) => {
        (t.stages[4] as { gate: object }).gate = { onReject: { returnTo: 'approval' } };
      });
      expect(messages(forward)).toEqual([
        'A rejected stage returns to itself or to an earlier stage. "approval" comes later.',
      ]);
    });

    it('wants maxRounds only where a run can return to', () => {
      const template = changed((t) => {
        (t.stages[2] as { maxRounds?: number }).maxRounds = 2;
      });
      expect(messages(template)).toEqual([
        'No stage returns to "feature", so it is entered once and needs no maxRounds.',
      ]);
    });
  });

  describe('approvals', () => {
    it('reads an approval in Cloud ALM from a field the work item has', () => {
      const template = changed((t) => {
        t.start = { workItem: 'feature', when: { field: 'status', becomes: 'X' } };
      });
      expect(messages(template)).toEqual(['A feature has no field "approvalState".']);
    });

    it('reads an approval in Cloud ALM from the approval state or the status only', () => {
      const template = changed((t) => {
        (t.stages[0]?.gate?.approval as { field: string }).field = 'priority';
      });
      expect(validateTemplate(template, fullSupport).problems).toEqual([
        {
          path: ['stages', 0, 'gate', 'approval', 'field'],
          message:
            'An approval in Cloud ALM uses the field "approvalState" or "status", not "priority".',
        },
      ]);
    });

    it('tells approved from rejected', () => {
      const template = changed((t) => {
        (t.stages[0]?.gate?.approval as { rejected: string }).rejected = 'APPROVED';
      });
      expect(messages(template)).toEqual(['Approved and rejected are the same value.']);
    });
  });

  describe('code and the development system (D34, GOV-10)', () => {
    const withoutAllowance = (change: (t: Parameters<Parameters<typeof changed>[0]>[0]) => void) =>
      changed((t) => {
        delete stepAt(t, 5, 0).unapproved;
        change(t);
      });
    const refusal =
      'Step "system" brings code into the development system before a person approved it in a pull request. Put an approval before it, use a sandbox, or allow it explicitly with "unapproved: allow".';

    it('refuses unapproved code in the development system unless the template allows it', () => {
      expect(messages(withoutAllowance(() => {}))).toEqual([refusal]);
    });

    it('wants the statuses of the work item that allow a deployment to the development system', () => {
      const template = changed((t) => {
        delete stepAt(t, 5, 0).workItemStatus;
      });
      expect(validateTemplate(template, fullSupport).problems).toEqual([
        {
          path: ['stages', 5, 'steps', 0, 'workItemStatus'],
          message:
            'Step "system" deploys to the development system, so it names the statuses of the work item that allow it (workItemStatus).',
        },
      ]);
    });

    it('accepts it after an approval in a pull request, and then says nothing', () => {
      const template = withoutAllowance((t) => {
        (t.stages[4] as { gate: object }).gate = {
          approval: { channel: 'pull-request', by: 'Reviewer' },
          onReject: { returnTo: 'implementation' },
        };
      });
      expect(validateTemplate(template, fullSupport)).toEqual({ problems: [], notices: [] });
    });

    it('does not take an approval in Cloud ALM for one: nobody knows who gave it (GOV-11)', () => {
      const template = withoutAllowance((t) => {
        (t.stages[4] as { gate: object }).gate = {
          approval: { channel: 'cloud-alm', field: 'status', approved: 'DONE' },
          onReject: { returnTo: 'implementation' },
        };
      });
      expect(messages(template)).toEqual([refusal]);
    });

    it('does not take the approval of the design for the approval of the code', () => {
      // The design was approved in a pull request, but the code was generated after it.
      expect(abapFeature.stages[1]?.gate?.approval?.channel).toBe('pull-request');
      expect(messages(withoutAllowance(() => {}))).toEqual([refusal]);
    });

    it('needs no allowance for a sandbox', () => {
      const template = withoutAllowance((t) => {
        (t.stages[5]?.steps?.[0] as { target: string }).target = 'sandbox';
      });
      expect(validateTemplate(template, fullSupport)).toEqual({ problems: [], notices: [] });
    });
  });

  it('reports what the installation cannot run (TPL-14)', () => {
    const support = {
      ...fullSupport,
      stepProblems: (step: { id: string; type: string }) =>
        step.type === 'cloud-alm' ? [`No executor is installed for step "${step.id}".`] : [],
    };
    expect(validateTemplate(abapFeature, support).problems).toEqual([
      {
        path: ['stages', 2, 'steps', 0],
        message: 'No executor is installed for step "create-feature".',
      },
    ]);
  });
});
