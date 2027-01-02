/**
 * The requirement review (requirements 7.4; architecture, section 7.3): the executor of agent
 * steps that run in the backend.
 *
 * It gathers what the agent reads, has the agent review, checks the answer against the form of a
 * review, keeps it, and writes the activity entry to the requirement. The agent itself touches
 * nothing: it gets text and returns text.
 *
 * A review that was made is not made again. When the step is carried out a second time, because
 * writing to Cloud ALM failed or the instance died in between, the stored review is used and only
 * what is missing is done.
 */
import { createHash } from 'node:crypto';
import {
  AGENT_INPUTS,
  AgentFailure,
  type AgentPort,
  type AgentTools,
  afterDeclined,
  agentUse,
  canonicalJson,
  cutNote,
  DEFAULT_LOOKUP_TURNS,
  entryMark,
  type JsonValue,
  REQUIREMENT_REVIEW_SCHEMA,
  type RequirementReview,
  readRequirementReview,
  renderDeclinedEntry,
  renderReviewEntry,
  type Stage,
  type Step,
  type StepExecutor,
  type StepRequest,
  type StepResult,
  type SystemPort,
  type SystemSession,
  stepTimeLimitMs,
  type TaskSection,
  type WorkItemDetail,
  type WorkItemPort,
  type WorkItemRef,
} from '@ecf/core';
import cds from '@sap/cds';
import { systemPort, workItemPort } from '../ports.ts';
import { expectTagAdded } from '../reading/expected-writes.ts';
import { continuedByRole } from './declined.ts';
import { knowledgeDocuments } from './knowledge.ts';
import { parseKept } from './material.ts';

const STATES = 'ecf.WorkItemStates';
const INVOCATIONS = 'ecf.AgentInvocations';
const ARTIFACTS = 'ecf.Artifacts';
const PUBLICATIONS = 'ecf.Publications';
const PROJECTS = 'ecf.Projects';
/**
 * How long a review may get, in tokens. While the agent looks things up, this much stays in
 * reserve for its answer: findings with their places and reasons, not a short verdict.
 */
const REVIEW_ANSWER_TOKENS = 8000;

const RESULT = 'requirement-review';
/** The tag on every work item a run of ECF works on. */
export const ECF_TAG = 'ECF';
/** The name of the link from a work item to its run. */
export const RUN_LINK_NAME = 'ECF run';
/** How many titles of other requirements a review is given at most. */
const MAX_TITLES = 300;

const LOG = cds.log('agents');

const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');

/** What the agent is told about what it was not given: the last section of its task. */
const notGivenSection = (notRead: readonly string[]): TaskSection => ({
  title: 'What you were not given',
  text: `${notRead.map((note) => `- ${note}`).join('\n')}\n\nDo not guess what these contain. Where your assessment depends on them, say so in an assumption or in what is to be confirmed.`,
  untrusted: false,
});

/** Whether a write failed because what it was to change is not there any more. */
const isGone = (error: unknown): boolean =>
  typeof error === 'object' && error !== null && (error as { status?: unknown }).status === 404;

export interface ReviewSettings {
  /**
   * The address under which people reach this installation, for example `https://ecf.example.com`.
   * Without it no link is written to work items.
   */
  publicUrl?: string;
}

interface StateRow {
  ID: string;
  displayId: string;
  type: string;
  fields: string;
}

interface Gathered {
  instructions: string;
  sections: TaskSection[];
  notRead: string[];
  detail: WorkItemDetail;
}

/** One lookup an agent made, for the record (AI-08). */
interface Lookup {
  tool: string;
  input: string;
  characters: number;
  failed: boolean;
  at: string;
}

/** What an agent that may look things up is told about it. Written by ECF, so it is trusted. */
const systemGuidance = (label: string) =>
  [
    `You can look things up in the SAP system ${label} with the tools you were given. They only read: search for objects, source and definitions, references, dependencies. You cannot change anything, and you see no business data.`,
    'Use them for what your assessment depends on: whether objects the requirement names exist, which custom objects are already there for the topic, whether an object or interface the solution would build on exists and is released.',
    'Each lookup takes time and money. Look up what would change your assessment, not everything that could be looked up, and stop when you know enough.',
    'Say in your findings, assumptions or points to confirm what you found, and what you looked for without finding it. One search that finds nothing does not prove that something is absent.',
  ].join('\n\n');

/** The permanent address of a run (VIS-18). */
export function runUrl(publicUrl: string, runId: string): string {
  return `${publicUrl.replace(/\/+$/, '')}/runs/${runId}`;
}

/**
 * Writes the entry of a run and stage to the work item: a new one, or in place of the one that
 * is there. The entry is found wherever it is known from: ECF's own note of it, or, when an
 * earlier attempt wrote it and could not note it, the entry itself in Cloud ALM.
 */
export async function writeReviewEntry(
  where: { readonly run: string; readonly stage: string; readonly workItem: WorkItemRef },
  port: WorkItemPort,
  html: string,
): Promise<void> {
  const writer = port.writer;
  if (!writer) throw new Error('Writing to Cloud ALM is switched off for this installation.');
  const ref: WorkItemRef = where.workItem;
  const { SELECT, INSERT, UPDATE } = cds.ql;
  const key = { run_ID: where.run, stage: where.stage, kind: 'comment' };
  const noted = (await cds.tx(() => SELECT.one.from(PUBLICATIONS).where(key))) as
    | { ID: string; externalId: string | null }
    | undefined;
  const mark = entryMark(where.run, where.stage);
  const commentId = noted?.externalId ?? (await writer.findComment(ref, mark));
  let writtenId: string;
  try {
    writtenId = await writer.putComment(ref, html, commentId ?? undefined);
  } catch (error) {
    // The entry ECF noted is gone: somebody deleted it in Cloud ALM. Every retry would fail
    // the same way while the review is kept and paid for. The entry is looked for by its
    // mark, and written anew where it is not found.
    if (!noted?.externalId || !isGone(error)) throw error;
    const found = await writer.findComment(ref, mark);
    writtenId = await writer.putComment(
      ref,
      html,
      found !== undefined && found !== noted.externalId ? found : undefined,
    );
  }
  const now = new Date().toISOString();
  await cds.tx(() =>
    noted
      ? UPDATE.entity(PUBLICATIONS)
          .set({ changedAt: now, externalId: writtenId })
          .where({ ID: noted.ID })
      : INSERT.into(PUBLICATIONS).entries({
          ID: cds.utils.uuid(),
          ...key,
          workItemKind: ref.kind,
          workItem: ref.id,
          externalId: writtenId,
          writtenAt: now,
        }),
  );
}

export class RequirementReviewExecutor implements StepExecutor {
  private readonly agent: AgentPort;
  private readonly settings: ReviewSettings;

  constructor(agent: AgentPort, settings: ReviewSettings = {}) {
    this.agent = agent;
    this.settings = settings;
  }

  uses() {
    return agentUse(this.agent);
  }

  problems(step: Step, _stage: Stage): readonly string[] {
    if (step.type !== 'agent') return [`Step "${step.id}" is no agent step.`];
    const problems: string[] = [];
    if (step.result !== RESULT || step.mode !== 'review') {
      problems.push(
        `In the backend this installation runs reviews: mode review with the result ${RESULT} or code-review. Step "${step.id}" asks for something else.`,
      );
    }
    if (step.limits?.cost !== undefined) problems.push(...this.agent.problems());
    if (step.publish && step.publish.store !== 'task-comment') {
      problems.push(
        `Step "${step.id}" reviews a requirement: its result is shown on the work item (publish with store task-comment).`,
      );
    }
    if (step.publish && !workItemPort()?.writer) {
      problems.push(
        `Step "${step.id}" writes its result to Cloud ALM, but writing to Cloud ALM is switched off for this installation.`,
      );
    }
    return problems;
  }

  /** What the agent reads, from the template's files, Cloud ALM, and what ECF has stored. */
  private async gather(request: StepRequest, port: WorkItemPort): Promise<Gathered | string> {
    const { step } = request;
    if (step.type !== 'agent') return 'The step is no agent step.';
    const ref: WorkItemRef = request.run.workItem;
    const detail = await port.readDetail(ref);
    if (!detail) return 'Cloud ALM no longer has this work item, or does not show it to ECF.';

    const file = async (path: string) => {
      const content = await request.file(path);
      if (content === undefined) throw new Error(`The file "${path}" of the template is missing.`);
      return content;
    };
    const instructions = await file(step.role);
    const sections: TaskSection[] = [];
    if (step.criteria !== undefined) {
      sections.push({
        title: 'Review criteria',
        text: await file(step.criteria),
        untrusted: false,
      });
    }
    for (const path of step.knowledge ?? []) {
      sections.push({
        title: `Project knowledge: ${path}`,
        text: await file(path),
        untrusted: false,
      });
    }

    // Project knowledge from Cloud ALM: guidelines to check against, and still material (AI-07).
    const knowledge = await knowledgeDocuments(port, step.documents ?? []);
    if (typeof knowledge === 'string') return knowledge;
    sections.push(...knowledge.sections);

    const inputs = new Set(step.inputs ?? AGENT_INPUTS);
    const notRead = [
      'the code repository: a requirement review does not read it',
      ...knowledge.notGiven,
    ];
    // What Cloud ALM did not return of the description and the documents (NFR-18).
    if (inputs.has('work-item') || inputs.has('linked-documents')) notRead.push(...detail.notRead);
    const display = request.run.workItem.displayId;

    if (inputs.has('work-item')) {
      sections.push({
        title: `The requirement to review (${display})`,
        text: `Title: ${detail.title}\n\nDescription:\n${detail.description || '(no description)'}`,
        untrusted: true,
      });
    }

    if (inputs.has('linked-documents')) {
      for (const document of detail.documents) {
        sections.push({
          title: `Document linked to the requirement (${document.displayId}${document.type ? `, type ${document.type}` : ''})`,
          text: `Title: ${document.title}\n\n${document.text || '(no text)'}`,
          untrusted: true,
        });
      }
    }

    // The links of the requirement that others put there. The link to a run is ECF's own, from
    // an earlier run or an earlier attempt of this step: it is no material, and nothing unread.
    const own =
      this.settings.publicUrl === undefined ? undefined : runUrl(this.settings.publicUrl, '');
    const links = detail.links.filter((link) => own === undefined || !link.url.startsWith(own));
    if (inputs.has('linked-work-items') && (detail.related.length > 0 || links.length > 0)) {
      const known = new Map<string, StateRow>();
      const ids = detail.related.map((related) => related.ref.id);
      if (ids.length > 0) {
        const rows = (await cds.tx(() =>
          cds.ql.SELECT.from(STATES)
            .columns('ID', 'displayId', 'type', 'fields')
            .where({ kind: 'task', ID: { in: ids } }),
        )) as StateRow[];
        for (const row of rows) known.set(row.ID, row);
      }
      const lines = detail.related.map((related) => {
        const row = known.get(related.ref.id);
        if (!row) return `- ${related.relation}: a work item ECF has not read`;
        const fields = JSON.parse(row.fields) as { title?: string; status?: string };
        return `- ${related.relation}: ${row.displayId} (${row.type}, status ${fields.status ?? 'unknown'}) ${fields.title ?? ''}`;
      });
      for (const link of links) lines.push(`- link: ${link.name} <${link.url}>`);
      sections.push({
        title: 'Work items and links attached to the requirement',
        text: lines.join('\n'),
        untrusted: true,
      });
      if (links.length > 0) {
        notRead.push('what the web links of the requirement point to: ECF opens no addresses');
      }
    }

    if (inputs.has('project-requirements')) {
      const rows = (await cds.tx(() =>
        cds.ql.SELECT.from(STATES)
          .columns('ID', 'displayId', 'fields')
          .where({ project_ID: request.run.project, kind: 'task', type: detail.item.type })
          .orderBy('displayId'),
      )) as StateRow[];
      const others = rows.filter((row) => row.ID !== ref.id);
      const titles = others
        .slice(0, MAX_TITLES)
        .map(
          (row) =>
            `- ${row.displayId}: ${(JSON.parse(row.fields) as { title?: string }).title ?? ''}`,
        );
      sections.push({
        title:
          'Titles of the other requirements of the project, to find duplicates and contradictions',
        text: titles.length > 0 ? titles.join('\n') : '(none)',
        untrusted: true,
      });
      if (others.length > MAX_TITLES) {
        notRead.push(
          `the titles of ${others.length - MAX_TITLES} further requirements of the project`,
        );
      }
      notRead.push('the descriptions of the other requirements: only their titles were given');
    }

    // What the agent was not given is said last, once it is settled whether it can look
    // things up in a system: see `execute`.
    return { instructions, sections, notRead, detail };
  }

  private writeEntry(request: StepRequest, port: WorkItemPort, html: string): Promise<void> {
    return writeReviewEntry(
      { run: request.run.id, stage: request.stage, workItem: request.run.workItem },
      port,
      html,
    );
  }

  /**
   * Says on the requirement that no model would review it. Who asked for the review reads Cloud
   * ALM, not ECF, and would otherwise wait for a review that does not come.
   */
  private async publishDeclined(
    request: StepRequest,
    port: WorkItemPort,
    continuedBy: string | undefined,
    category: string | undefined,
  ): Promise<void> {
    const url =
      this.settings.publicUrl === undefined
        ? undefined
        : runUrl(this.settings.publicUrl, request.run.id);
    // The entry takes the place of the one this stage wrote before. Where that was a review, of
    // an earlier round, the entry says that there was one and where it is kept.
    const earlier = (await cds.tx(() =>
      cds.ql.SELECT.one
        .from(ARTIFACTS)
        .columns('ID')
        .where({ run_ID: request.run.id, stage: request.stage, kind: RESULT }),
    )) as { ID: string } | undefined;
    await this.writeEntry(
      request,
      port,
      renderDeclinedEntry({
        agent: { product: this.agent.product },
        ...(category === undefined ? {} : { category }),
        runId: request.run.id,
        stage: request.stage,
        ...(url === undefined ? {} : { runUrl: url }),
        ...(earlier ? { replacesReview: true } : {}),
        ...(continuedBy === undefined ? {} : { continuedBy }),
      }),
    );
  }

  /** Writes the activity entry, the link and the tag, each once (VIS-02, VIS-05, VIS-08). */
  private async publish(
    request: StepRequest,
    port: WorkItemPort,
    review: RequirementReview,
    model: string,
    notRead: readonly string[],
    tags: readonly string[],
    system: { label: string; lookups: number } | undefined,
  ): Promise<void> {
    const writer = port.writer;
    if (!writer) throw new Error('Writing to Cloud ALM is switched off for this installation.');
    const ref: WorkItemRef = request.run.workItem;
    const { SELECT, INSERT, UPDATE } = cds.ql;
    const key = { run_ID: request.run.id, stage: request.stage };
    const published = async (kind: string) =>
      (await cds.tx(() => SELECT.one.from(PUBLICATIONS).where({ ...key, kind }))) as
        | { ID: string; externalId: string | null }
        | undefined;
    const note = async (kind: string, existing: { ID: string } | undefined) => {
      const now = new Date().toISOString();
      await cds.tx(() =>
        existing
          ? UPDATE.entity(PUBLICATIONS).set({ changedAt: now }).where({ ID: existing.ID })
          : INSERT.into(PUBLICATIONS).entries({
              ID: cds.utils.uuid(),
              ...key,
              kind,
              workItemKind: ref.kind,
              workItem: ref.id,
              externalId: null,
              writtenAt: now,
            }),
      );
    };

    const url =
      this.settings.publicUrl === undefined
        ? undefined
        : runUrl(this.settings.publicUrl, request.run.id);
    const html = renderReviewEntry(review, {
      agent: { product: this.agent.product, model },
      notRead,
      runId: request.run.id,
      stage: request.stage,
      ...(url === undefined ? {} : { runUrl: url }),
      ...(system === undefined ? {} : { system }),
    });
    await this.writeEntry(request, port, html);

    if (url !== undefined) {
      const link = await published('link');
      await writer.ensureLink(ref, { name: RUN_LINK_NAME, url });
      await note('link', link);
    }

    const tag = await published('tag');
    if (!tags.some((each) => each.toLowerCase() === ECF_TAG.toLowerCase())) {
      // The reader will see the tag as a change. It is ECF's own, and starts nothing (CALM-08).
      await expectTagAdded(ref, ECF_TAG);
    }
    if (!(await writer.ensureTag(ref, ECF_TAG))) {
      LOG.warn('Cloud ALM did not keep the tag', { workItem: ref.id, tag: ECF_TAG });
    }
    await note('tag', tag);
  }

  async execute(request: StepRequest): Promise<StepResult> {
    const { step } = request;
    const port = workItemPort();
    if (step.type !== 'agent' || !port) {
      return { outcome: 'failed', reason: 'No connection to Cloud ALM is configured.' };
    }
    const { SELECT, INSERT } = cds.ql;
    const at = {
      run_ID: request.run.id,
      stage: request.stage,
      round: request.round,
      step: step.id,
    };
    // When the time of the step is up: an agent that looks things up answers before that.
    const deadline = Date.now() + stepTimeLimitMs(step);

    const gathered = await this.gather(request, port);
    if (typeof gathered === 'string') return { outcome: 'failed', reason: gathered };
    const tags = Array.isArray(gathered.detail.item.fields.tags)
      ? gathered.detail.item.fields.tags
      : [];

    // The SAP system, where the template allows the step to look things up (D44). A step that
    // may look and has no system to look at says so.
    let systemToRead: SystemPort | undefined;
    if (step.sapSystem === 'read') {
      const project = (await cds.tx(() =>
        SELECT.one
          .from(PROJECTS)
          .columns('sapSystem', 'sandboxSystem')
          .where({ ID: request.run.project }),
      )) as { sapSystem: string | null; sandboxSystem: string | null } | undefined;
      // The development system where the project names one, its sandbox otherwise.
      const named = project?.sapSystem ?? project?.sandboxSystem ?? null;
      systemToRead = named ? systemPort(named) : undefined;
      if (!systemToRead) {
        gathered.notRead.push(
          named
            ? `the SAP system ${named}: it is not connected to this installation`
            : 'the SAP system: none is named for this project',
        );
      }
    }

    // A review that was made for this round of this stage is not paid for twice.
    const kept = (await cds.tx(() =>
      SELECT.one
        .from(ARTIFACTS)
        .columns('content', 'invocation_ID')
        .where({ ...at, kind: RESULT })
        .orderBy('createdAt desc'),
    )) as { content: string; invocation_ID: string | null } | undefined;
    let review: RequirementReview;
    let model: string;
    let system: { label: string; lookups: number } | undefined;
    if (kept) {
      review = parseKept<RequirementReview>(kept.content, 'the review of the requirement');
      const invocation = (await cds.tx(() =>
        SELECT.one
          .from(INVOCATIONS)
          .columns('answeredBy', 'sapSystem', 'lookups')
          .where({ ID: kept.invocation_ID }),
      )) as
        | { answeredBy: string | null; sapSystem: string | null; lookups: number | null }
        | undefined;
      model = invocation?.answeredBy ?? this.agent.model;
      if (invocation?.sapSystem) {
        system = { label: invocation.sapSystem, lookups: invocation.lookups ?? 0 };
      }
    } else {
      const costLimit = step.limits?.cost;
      if (costLimit === undefined) {
        return { outcome: 'failed', reason: `Step "${step.id}" has no cost limit.` };
      }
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
        instructionsHash: sha256(gathered.instructions),
        inputsHash: sha256(canonicalJson(gathered.sections as unknown as JsonValue)),
        inputs: canonicalJson(
          gathered.sections.map((section) => ({
            title: section.title,
            characters: section.text.length,
            untrusted: section.untrusted,
          })),
        ),
        outcome,
        costLimit,
        startedAt,
        endedAt: new Date().toISOString(),
        ...more,
      });
      const record = (outcome: string, more: Record<string, unknown>) =>
        cds.tx(() => INSERT.into(INVOCATIONS).entries(invocation(outcome, more)));

      const lookups: Lookup[] = [];
      let session: SystemSession | undefined;
      let tools: AgentTools | undefined;
      if (systemToRead) {
        try {
          session = await systemToRead.open(request.signal);
        } catch (error) {
          // A review that was to look at the system is not made without it.
          return {
            outcome: 'failed',
            reason: error instanceof Error ? error.message : String(error),
          };
        }
        const open = session;
        system = { label: systemToRead.label, lookups: 0 };
        tools = {
          definitions: open.tools,
          maxTurns: step.limits?.turns ?? DEFAULT_LOOKUP_TURNS,
          call: async (name, input) => {
            const outcome = await open.call(name, input);
            lookups.push({
              tool: name.slice(0, 60),
              input: JSON.stringify(input).slice(0, 2000),
              characters: outcome.text.length,
              failed: outcome.failed,
              at: new Date().toISOString(),
            });
            return outcome;
          },
        };
      }
      // What the agent is told depends on what it can do, so it is settled only now.
      if (system) {
        gathered.sections.push({
          title: `The SAP system ${system.label}`,
          text: systemGuidance(system.label),
          untrusted: false,
        });
      }
      gathered.sections.push(notGivenSection(gathered.notRead));
      /** The lookups of this call, kept with it. */
      const lookedUp = () => ({
        requests: null as number | null,
        sapSystem: system?.label ?? null,
        lookups: system ? lookups.length : null,
        toolCalls: lookups.map((lookup, index) => ({ sequence: index + 1, ...lookup })),
      });

      let answer: Awaited<ReturnType<AgentPort['run']>>;
      try {
        answer = await this.agent.run({
          instructions: gathered.instructions,
          sections: gathered.sections,
          schema: REQUIREMENT_REVIEW_SCHEMA,
          costLimit,
          signal: request.signal,
          ...(tools ? { tools } : {}),
          answerTokens: REVIEW_ANSWER_TOKENS,
          // A part that is missing or empty: the agent is told and asked once more, in the
          // same conversation, before the paid answer is given up.
          check: (result) => {
            const checked = readRequirementReview(result);
            return 'fault' in checked ? checked.fault : undefined;
          },
          deadline,
        });
      } catch (error) {
        if (!(error instanceof AgentFailure)) throw error;
        await record(error.kind, {
          ...lookedUp(),
          reason: error.message.slice(0, 1000),
          declinedAs: error.category ?? null,
          answeredBy: error.model ?? null,
          inputTokens: error.usage?.inputTokens ?? null,
          outputTokens: error.usage?.outputTokens ?? null,
          cost: error.cost ?? null,
        });
        if (error.kind !== 'declined') return { outcome: 'failed', reason: error.message };
        // No fault a developer repairs: the reason says what can be done, and the requirement
        // says that there is no review. The step has failed whether or not that could be written.
        const role = await continuedByRole(request);
        if (step.publish) {
          await this.publishDeclined(request, port, role, error.category).catch((failure) =>
            LOG.warn('the entry for a declined review could not be written', {
              run: request.run.id,
              reason: failure instanceof Error ? failure.message : String(failure),
            }),
          );
        }
        return {
          outcome: 'failed',
          reason: `${error.message} ${afterDeclined('the requirement', role)}`,
        };
      } finally {
        await session?.close().catch(() => {});
      }
      if (system) system = { ...system, lookups: lookups.length };
      const spent = {
        ...lookedUp(),
        requests: answer.requests,
        answeredBy: answer.model,
        inputTokens: answer.usage.inputTokens,
        outputTokens: answer.usage.outputTokens,
        cost: answer.cost,
        requestId: answer.requestId,
      };
      const read = readRequirementReview(answer.result);
      if ('fault' in read) {
        const reason = `The answer of the agent is not a requirement review: ${read.fault}`;
        await record('invalid', { reason, ...spent });
        return { outcome: 'failed', reason };
      }
      review = read.review;
      model = answer.model;
      const content = canonicalJson(review as unknown as JsonValue);
      // The call and its result are kept together: there is no review without its record.
      await cds.tx(async () => {
        await INSERT.into(INVOCATIONS).entries(
          invocation('answered', {
            ...spent,
            reason:
              [...(answer.notes ?? []), cutNote(read.cut) ?? ''].join(' ').trim().slice(0, 1000) ||
              null,
          }),
        );
        await INSERT.into(ARTIFACTS).entries({
          ID: cds.utils.uuid(),
          ...at,
          kind: RESULT,
          content,
          hash: sha256(content),
          aiGenerated: true,
          invocation_ID: invocationId,
          createdAt: new Date().toISOString(),
        });
      });
    }

    if (step.publish) {
      await this.publish(request, port, review, model, gathered.notRead, tags, system);
    }
    const high = review.findings.filter((finding) => finding.severity === 'high').length;
    return {
      outcome: 'succeeded',
      outputs: { verdict: review.verdict, approach: review.approach.kind },
      summary: `Verdict ${review.verdict}, approach ${review.approach.kind}, ${review.findings.length} findings (${high} high).`,
    };
  }
}
