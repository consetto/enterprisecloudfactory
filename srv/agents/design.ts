/**
 * The draft of a technical design by an AI agent (requirements SOL-01, SOL-03; architecture,
 * section 7.13).
 *
 * The agent works in the backend. It reads the repository as the governing branch has it and,
 * where the template allows, the SAP system of the project, both through tools that only read,
 * and answers in the form of a design. ECF writes the design file from the answer, commits it on
 * a branch of its own and opens a pull request: reviewers comment on its lines or change it
 * there, and merging it makes it the approved design the code is written to.
 *
 * A run has one pull request at a time. The design's is merged before the one for the code is
 * opened (section 11, point 70).
 */
import { createHash } from 'node:crypto';
import {
  AgentFailure,
  type AgentPort,
  type AgentStep,
  type AgentTools,
  callRepositoryTool,
  canonicalJson,
  commitMessage,
  DEFAULT_LOOKUP_TURNS,
  DESIGN_SCHEMA,
  type Design,
  designBranch,
  designPullRequestBody,
  isRepositoryTool,
  type JsonValue,
  judgeChange,
  pullRequestTitle,
  REPOSITORY_TOOLS,
  type RequirementReview,
  readDesign,
  renderDesign,
  type Stage,
  type Step,
  type StepExecutor,
  type StepRequest,
  type StepResult,
  type SystemSession,
  type TaskSection,
} from '@ecf/core';
import cds from '@sap/cds';
import { recordAuditEvent } from '../audit/audit-store.ts';
import { commitOnBranch, pullRequestOfRun } from '../git/own-changes.ts';
import { gitProvider, systemPort, workItemPort } from '../ports.ts';
import { pathOf, reviewText } from './code-review.ts';
import { type DocumentRead, knowledgeDocuments } from './knowledge.ts';

export const DESIGN = 'design';
/** The answer of the agent, kept before anything is committed, so that a repetition asks no agent again. */
const DESIGN_DRAFT = 'design-draft';

const INVOCATIONS = 'ecf.AgentInvocations';
const ARTIFACTS = 'ecf.Artifacts';
const PROJECTS = 'ecf.Projects';
const LINKS = 'ecf.RunPullRequests';
/**
 * How long a design may get, in tokens: it is a document. While the agent looks things up,
 * this much stays in reserve for it.
 */
const DESIGN_ANSWER_TOKENS = 16_000;

const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');

/** A design as ECF keeps it: what the agent drafted, and where ECF put it. */
export interface DesignRecord {
  readonly design: Design;
  readonly repository: string;
  readonly path: string;
  readonly branch: string;
  readonly pullRequest: number;
  /** The commit the agent read, and the commit ECF wrote. */
  readonly base: string;
  readonly commit: string;
  readonly agent: { readonly product: string; readonly model: string };
  /** What the draft was not given, in words for people. */
  readonly notGiven: readonly string[];
  readonly system: { readonly label: string; readonly lookups: number } | null;
  /** The Cloud ALM documents given as project knowledge, each in the version read (AI-07). */
  readonly documents: readonly DocumentRead[];
  /** The person who answers for the design (GOV-04). */
  readonly accountable: string | null;
}

/** What the agent answered, with what ECF knew when it asked. */
interface Draft {
  readonly design: Design;
  readonly base: string;
  readonly model: string;
  readonly notGiven: readonly string[];
  readonly system: DesignRecord['system'];
  readonly documents: readonly DocumentRead[];
}

const repositoryGuidance = [
  'With the tools repo_list, repo_read and repo_search you read the repository as the branch has it that the change will go to: every text file, as it is now.',
  'Read what the requirement touches before you design: the objects it names, their tests, and how the project builds things of this kind. A design that fits what is there is worth more than one that starts anew.',
  'Name objects as the repository names them. An object you propose and that does not exist yet is new; say so.',
].join('\n\n');

const systemGuidance = (label: string) =>
  [
    `You can look things up in the SAP system ${label} with the tools whose names start with SAP. They only read: search for objects, source and definitions, references, dependencies. You see no business data.`,
    'Use them for what git does not hold: whether an object of the SAP standard that the design builds on exists and is released, how an object outside the repository is defined, whether a name you propose is taken.',
    'Each lookup takes time and money. Look up what would change the design, and stop when you know enough. Do not claim that something exists or is released without having looked it up; say that you assume it.',
  ].join('\n\n');

/** One call of a tool, for the record (AI-08). */
interface ToolCall {
  tool: string;
  input: string;
  characters: number;
  failed: boolean;
  at: string;
}

const failed = (reason: string): StepResult => ({ outcome: 'failed', reason });

export class DesignExecutor implements StepExecutor {
  private readonly agent: AgentPort;

  constructor(agent: AgentPort) {
    this.agent = agent;
  }

  problems(step: Step, _stage: Stage): readonly string[] {
    if (step.type !== 'agent') return [`Step "${step.id}" is no agent step.`];
    const problems: string[] = [];
    if (step.mode !== 'generate') {
      problems.push(`Step "${step.id}" has the result ${DESIGN}, so its mode is generate.`);
    }
    if (step.artifact?.store !== 'git') {
      problems.push(
        `Step "${step.id}" drafts a design and has to say where the file goes: artifact with store git and a path.`,
      );
    }
    if (step.publish !== undefined) {
      problems.push(
        `Step "${step.id}" drafts a design. It is shown as a pull request and needs no publish.`,
      );
    }
    if (step.inputs !== undefined) {
      problems.push(
        `Step "${step.id}" drafts a design: it reads the requirement and the repository, and its inputs cannot be chosen.`,
      );
    }
    if (!gitProvider()) {
      problems.push(
        `Step "${step.id}" writes a design to a repository, but no git provider is configured for this installation.`,
      );
    }
    if (step.limits?.cost !== undefined) problems.push(...this.agent.problems());
    return problems;
  }

  /** Asks the agent for the design. */
  private async draft(
    request: StepRequest,
    step: AgentStep,
    costLimit: number,
    files: ReadonlyMap<string, string>,
    base: string,
    path: string,
  ): Promise<Draft | string> {
    const { SELECT, INSERT } = cds.ql;
    const at = {
      run_ID: request.run.id,
      stage: request.stage,
      round: request.round,
      step: step.id,
    };
    const file = async (name: string) => {
      const content = await request.file(name);
      if (content === undefined) throw new Error(`The file "${name}" of the template is missing.`);
      return content;
    };
    const instructions = await file(step.role);
    const sections: TaskSection[] = [];
    const notGiven: string[] = [];

    for (const name of step.knowledge ?? []) {
      sections.push({
        title: `Project knowledge: ${name}`,
        text: await file(name),
        untrusted: false,
      });
    }
    const port = workItemPort();
    const knowledge = await knowledgeDocuments(port, step.documents ?? []);
    if (typeof knowledge === 'string') return knowledge;
    sections.push(...knowledge.sections);
    notGiven.push(...knowledge.notGiven);

    const detail = await port?.readDetail(request.run.workItem);
    if (!detail) return 'Cloud ALM no longer has this work item, or does not show it to ECF.';
    notGiven.push(...detail.notRead);
    sections.push({
      title: `The requirement to design for (${request.run.workItem.displayId})`,
      text: `Title: ${detail.title}\n\nDescription:\n${detail.description || '(no description)'}`,
      untrusted: true,
    });
    const reviewed = (await cds.tx(() =>
      SELECT.one
        .from(ARTIFACTS)
        .columns('content')
        .where({ run_ID: request.run.id, kind: 'requirement-review' })
        .orderBy('createdAt desc'),
    )) as { content: string } | undefined;
    if (reviewed) {
      sections.push({
        title: 'What the AI review of the requirement found in this run',
        text: reviewText(JSON.parse(reviewed.content) as RequirementReview),
        untrusted: true,
      });
    }
    const existing = files.get(path);
    if (existing !== undefined) {
      sections.push({
        title: `The design that exists for this work item (${path})`,
        text: existing,
        untrusted: true,
      });
    }
    sections.push({
      title: 'How you read the repository',
      text: repositoryGuidance,
      untrusted: false,
    });

    // The SAP system, where the template lets the step read it (D44).
    let session: SystemSession | undefined;
    let label: string | undefined;
    if (step.sapSystem === 'read') {
      const project = (await cds.tx(() =>
        SELECT.one
          .from(PROJECTS)
          .columns('sapSystem', 'sandboxSystem')
          .where({ ID: request.run.project }),
      )) as { sapSystem: string | null; sandboxSystem: string | null } | undefined;
      // The development system where the project names one, its sandbox otherwise.
      const named = project?.sapSystem ?? project?.sandboxSystem ?? null;
      const system = named ? systemPort(named) : undefined;
      if (!system) {
        notGiven.push(
          named
            ? `the SAP system ${named}: it is not connected to this installation`
            : 'the SAP system: none is named for this project',
        );
      } else {
        try {
          session = await system.open(request.signal);
          label = system.label;
        } catch (error) {
          return (error as Error).message;
        }
      }
    } else {
      notGiven.push('the SAP system: the template does not let this step read it');
    }

    try {
      if (label !== undefined) {
        sections.push({
          title: `The SAP system ${label}`,
          text: systemGuidance(label),
          untrusted: false,
        });
      }
      sections.push({
        title: 'What you were not given',
        text:
          notGiven.length === 0
            ? 'Nothing is known to be missing.'
            : `${notGiven.map((note) => `- ${note}`).join('\n')}\n\nDo not guess what these contain. Where the design depends on them, say so in an assumption or an open point.`,
        untrusted: false,
      });

      const calls: ToolCall[] = [];
      let lookups = 0;
      const open = session;
      const tools: AgentTools = {
        definitions: [...REPOSITORY_TOOLS, ...(open?.tools ?? [])],
        maxTurns: step.limits?.turns ?? DEFAULT_LOOKUP_TURNS,
        call: async (name, input) => {
          let outcome: { text: string; failed: boolean };
          if (isRepositoryTool(name)) {
            outcome = callRepositoryTool(files, name, input);
          } else if (open) {
            lookups += 1;
            outcome = await open.call(name, input);
          } else {
            outcome = { text: `There is no tool "${name}".`, failed: true };
          }
          calls.push({
            tool: name.slice(0, 60),
            input: JSON.stringify(input).slice(0, 2000),
            characters: outcome.text.length,
            failed: outcome.failed,
            at: new Date().toISOString(),
          });
          return outcome;
        },
      };

      const invocationId = cds.utils.uuid();
      const startedAt = new Date().toISOString();
      /** The record of this call (AI-08), whatever its outcome. */
      const invocation = (outcome: string, more: Record<string, unknown>) => ({
        ID: invocationId,
        ...at,
        attempt: request.attempt,
        product: this.agent.product,
        model: this.agent.model,
        endpoint: this.agent.endpoint,
        instructionsHash: sha256(instructions),
        inputsHash: sha256(canonicalJson(sections as unknown as JsonValue)),
        inputs: canonicalJson(
          sections.map((section) => ({
            title: section.title,
            characters: section.text.length,
            untrusted: section.untrusted,
          })),
        ),
        outcome,
        costLimit,
        startedAt,
        endedAt: new Date().toISOString(),
        sapSystem: label ?? null,
        lookups: label === undefined ? null : lookups,
        toolCalls: calls.map((call, index) => ({ sequence: index + 1, ...call })),
        ...more,
      });

      let answer: Awaited<ReturnType<AgentPort['run']>>;
      try {
        answer = await this.agent.run({
          instructions,
          sections,
          schema: DESIGN_SCHEMA,
          costLimit,
          signal: request.signal,
          tools,
          answerTokens: DESIGN_ANSWER_TOKENS,
        });
      } catch (error) {
        if (!(error instanceof AgentFailure)) throw error;
        await cds.tx(() =>
          INSERT.into(INVOCATIONS).entries(
            invocation(error.kind, {
              requests: null,
              reason: error.message.slice(0, 1000),
              answeredBy: error.model ?? null,
              inputTokens: error.usage?.inputTokens ?? null,
              outputTokens: error.usage?.outputTokens ?? null,
              cost: error.cost ?? null,
            }),
          ),
        );
        return error.message;
      }
      const spent = {
        requests: answer.requests,
        answeredBy: answer.model,
        inputTokens: answer.usage.inputTokens,
        outputTokens: answer.usage.outputTokens,
        cost: answer.cost,
        requestId: answer.requestId,
      };
      const read = readDesign(answer.result);
      if ('fault' in read) {
        const reason = `The answer of the agent is not a design: ${read.fault}`;
        await cds.tx(() =>
          INSERT.into(INVOCATIONS).entries(invocation('invalid', { reason, ...spent })),
        );
        return reason;
      }
      const draft: Draft = {
        design: read.design,
        base,
        model: answer.model,
        notGiven,
        system: label === undefined ? null : { label, lookups },
        documents: knowledge.documents,
      };
      const content = canonicalJson(draft as unknown as JsonValue);
      // The call and its answer are kept together: a repetition of the step finds the answer.
      await cds.tx(async () => {
        await INSERT.into(INVOCATIONS).entries(
          invocation('answered', {
            ...spent,
            reason: (answer.notes ?? []).join(' ').slice(0, 1000) || null,
          }),
        );
        await INSERT.into(ARTIFACTS).entries({
          ID: cds.utils.uuid(),
          ...at,
          kind: DESIGN_DRAFT,
          content,
          hash: sha256(content),
          aiGenerated: true,
          invocation_ID: invocationId,
          createdAt: new Date().toISOString(),
        });
      });
      return draft;
    } finally {
      await session?.close().catch(() => {});
    }
  }

  async execute(request: StepRequest): Promise<StepResult | 'accepted'> {
    const { SELECT, INSERT } = cds.ql;
    const provider = gitProvider();
    const step = request.step;
    if (step.type !== 'agent' || !provider) {
      return failed('No git provider is configured for this installation.');
    }
    const costLimit = step.limits?.cost;
    if (costLimit === undefined) return failed(`Step "${step.id}" has no cost limit.`);
    if (step.artifact?.store !== 'git')
      return failed(`Step "${step.id}" names no file for the design.`);
    const path = pathOf(step.artifact.path, request);
    const at = {
      run_ID: request.run.id,
      stage: request.stage,
      round: request.round,
      step: step.id,
    };

    const project = (await cds.tx(() =>
      SELECT.one.from(PROJECTS).columns('repository', 'branch').where({ ID: request.run.project }),
    )) as { repository: string | null; branch: string | null } | undefined;
    if (!project?.repository) return failed('The project of the run has no repository connected.');
    const repository = provider.repository(project.repository);
    const target = project.branch ?? (await repository.info()).defaultBranch;
    const governing = await repository.branchHead(target);
    if (governing === null) return failed(`${project.repository} has no branch ${target}.`);

    const detail = await workItemPort()?.readDetail(request.run.workItem);
    if (!detail)
      return failed('Cloud ALM no longer has this work item, or does not show it to ECF.');
    // Where the design goes: the branch of the run's pull request, or the design branch of the work item.
    const link = (await cds.tx(() =>
      SELECT.one.from(LINKS).columns('branch').where({ run_ID: request.run.id }),
    )) as { branch: string } | undefined;
    const branch = link?.branch ?? designBranch(request.run.workItem.displayId, detail.title);
    if (branch === target) {
      return failed(
        `The design would go to ${target} itself. ECF writes to branches of its own only.`,
      );
    }
    const existing = await repository.branchHead(branch);
    if (link && existing === null) {
      return failed(`The branch ${branch} of the run's pull request no longer exists.`);
    }
    const head = existing ?? governing;

    // The answer of an earlier delivery of this step, where there is one: the agent is asked once.
    const kept = (await cds.tx(() =>
      SELECT.one
        .from(ARTIFACTS)
        .columns('content')
        .where({ ...at, kind: DESIGN_DRAFT }),
    )) as { content: string } | undefined;
    let draft: Draft;
    if (kept) {
      draft = JSON.parse(kept.content) as Draft;
    } else {
      const revision = await repository.files(head);
      const drafted = await this.draft(request, step, costLimit, revision.files, head, path);
      if (typeof drafted === 'string') return failed(drafted);
      draft = drafted;
    }

    const content = renderDesign(draft.design, {
      displayId: request.run.workItem.displayId,
      title: detail.title,
      agent: { product: this.agent.product, model: draft.model },
      run: request.run.id,
    });
    const refused = judgeChange({
      changes: [{ path, content }],
      binary: [],
      folders: [],
      only: [path],
    });
    if (refused.length > 0) {
      return failed(`The design was not committed. ${refused.join(' ')}`);
    }

    // Commit, unless a delivery before this one already did.
    let commit: string;
    if (existing !== null && (await repository.file(existing, path)) === content) {
      commit = existing;
    } else {
      const written = await commitOnBranch(repository, {
        branch,
        head,
        message: commitMessage({
          displayId: request.run.workItem.displayId,
          summary: `Design. ${draft.design.summary}`,
          run: request.run.id,
          stage: request.stage,
          round: request.round,
          model: draft.model,
          product: this.agent.product,
          accountable: request.accountable,
        }),
        changes: [{ path, content }],
      });
      if ('refused' in written) return failed(written.refused);
      commit = written.commit;
    }

    const pullRequest = await pullRequestOfRun(repository, {
      run: request.run.id,
      stage: request.stage,
      branch,
      target,
      commit,
      title: pullRequestTitle({
        displayId: request.run.workItem.displayId,
        title: `Design for ${detail.title}`,
      }),
      body: designPullRequestBody({
        displayId: request.run.workItem.displayId,
        path,
        summary: draft.design.summary,
        openPoints: draft.design.openPoints,
        accountable: request.accountable,
      }),
    });

    const record: DesignRecord = {
      design: draft.design,
      repository: project.repository,
      path,
      branch,
      pullRequest,
      base: draft.base,
      commit,
      agent: { product: this.agent.product, model: draft.model },
      notGiven: draft.notGiven,
      system: draft.system,
      documents: draft.documents,
      accountable: request.accountable,
    };
    const recorded = canonicalJson(record as unknown as JsonValue);
    const already = (await cds.tx(() =>
      SELECT.one
        .from(ARTIFACTS)
        .columns('ID')
        .where({ ...at, kind: DESIGN }),
    )) as { ID: string } | undefined;
    if (!already) {
      await cds.tx(async () => {
        // The design is what the agent drafted: its record names the same call (VIS-18).
        const drafted = (await SELECT.one
          .from(ARTIFACTS)
          .columns('invocation_ID')
          .where({ ...at, kind: DESIGN_DRAFT })) as { invocation_ID: string | null } | undefined;
        await INSERT.into(ARTIFACTS).entries({
          ID: cds.utils.uuid(),
          ...at,
          kind: DESIGN,
          content: recorded,
          hash: sha256(recorded),
          aiGenerated: true,
          invocation_ID: drafted?.invocation_ID ?? null,
          createdAt: new Date().toISOString(),
        });
        await recordAuditEvent({
          actor: { kind: 'system', id: 'run-engine' },
          action: 'run.design-committed',
          subject: { type: 'run', id: request.run.id },
          details: {
            stage: request.stage,
            round: request.round,
            repository: project.repository,
            branch,
            path,
            commit,
            base: draft.base,
            model: draft.model,
            accountable: request.accountable,
          },
        });
      });
    }
    return {
      outcome: 'succeeded',
      outputs: { commit, path },
      summary: `Design drafted in ${path}, commit ${commit.slice(0, 10)}, pull request ${pullRequest}. ${draft.design.summary}`,
    };
  }
}
