/**
 * The feature of a run in Cloud ALM (requirements SOL-06, CALM-06, CALM-07; architecture, section
 * 7.14).
 *
 * In Cloud ALM transport requests and deployments hang on features, not on requirements. So a
 * run that builds something works for one feature: the one an earlier run created for the
 * requirement, else the one a person linked to it, else a new one that ECF creates from the
 * approved design and links. ECF then adds the pull request of the code to the feature as a
 * link, and sets the feature to "in implementation" once code of the run is on a transport
 * request. It writes no comment to a feature (D26) and never moves it further.
 *
 * A feature that is linked to a requirement through a user story is not found yet: ECF reads
 * the features linked to the requirement directly.
 */
import {
  escapeHtml,
  type LinkedFeature,
  type Stage,
  type Step,
  type StepExecutor,
  type StepRequest,
  type StepResult,
  type WebLink,
} from '@ecf/core';
import cds from '@sap/cds';
import { recordAuditEvent } from '../audit/audit-store.ts';
import { workItemPort } from '../ports.ts';
import { expectAppearance, expectWrite, withdrawExpectation } from '../reading/expected-writes.ts';

const FEATURES = 'ecf.RunFeatures';
const ARTIFACTS = 'ecf.Artifacts';
const LINKS = 'ecf.RunPullRequests';
const PAST = 'ecf.RunPullRequestsPast';

const LOG = cds.log('work-items');

/** Why a step failed that found several features: naming one lets it run again. */
export const SEVERAL_FEATURES = 'The requirement has several features linked';

export interface FeatureSettings {
  /** The address under which people reach this installation. Without it no link to the run is written. */
  publicUrl?: string;
}

interface FeatureRow {
  feature: string;
  displayId: string;
  title: string;
  origin: 'created' | 'taken' | 'named' | 'itself';
}

/** How ECF finds the feature it created for a requirement, whichever run created it. */
export const featureMarker = (requirementId: string) => `ecf:requirement:${requirementId}`;

const failed = (reason: string): StepResult => ({ outcome: 'failed', reason });

/** The feature a run works for, or nothing while it has none. */
export async function featureOfRun(runId: string): Promise<FeatureRow | undefined> {
  const { SELECT } = cds.ql;
  return (await cds.tx(() => SELECT.one.from(FEATURES).where({ run_ID: runId }))) as
    | FeatureRow
    | undefined;
}

async function keep(
  runId: string,
  feature: LinkedFeature,
  origin: FeatureRow['origin'],
  by: { kind: 'system' | 'person'; id: string },
  stage: string,
): Promise<void> {
  const { UPSERT } = cds.ql;
  await cds.tx(async () => {
    await UPSERT.into(FEATURES).entries({
      run_ID: runId,
      feature: feature.id,
      displayId: feature.displayId,
      title: feature.title.slice(0, 600),
      origin,
      setAt: new Date().toISOString(),
      setBy: by.id,
      linkedAt: null,
    });
    await recordAuditEvent({
      actor: by,
      action: origin === 'created' ? 'run.feature-created' : 'run.feature-taken',
      subject: { type: 'run', id: runId },
      details: { stage, feature: feature.id, displayId: feature.displayId, origin },
    });
  });
}

/** Carries out steps of the type `cloud-alm`: the feature of a run. */
export class FeatureExecutor implements StepExecutor {
  private readonly settings: FeatureSettings;

  constructor(settings: FeatureSettings = {}) {
    this.settings = settings;
  }

  problems(step: Step, _stage: Stage): readonly string[] {
    if (step.type !== 'cloud-alm') return [];
    return workItemPort()?.writer
      ? []
      : [
          `Step "${step.id}" creates a feature in Cloud ALM, but writing to Cloud ALM is switched off for this installation.`,
        ];
  }

  /** What ECF writes into a feature it creates: what the approved design proposes, and where it is. */
  private async description(request: StepRequest): Promise<{ html: string; links: WebLink[] }> {
    const { SELECT } = cds.ql;
    const links: WebLink[] = [];
    const parts: string[] = [];
    const kept = (await cds.tx(() =>
      SELECT.one
        .from(ARTIFACTS)
        .columns('content')
        .where({ run_ID: request.run.id, kind: 'design' })
        .orderBy('createdAt desc'),
    )) as { content: string } | undefined;
    if (kept) {
      const record = JSON.parse(kept.content) as {
        design: { summary: string };
        path: string;
        pullRequest: number;
        repository: string;
        agent?: { product: string; model: string };
      };
      parts.push(`<p>${escapeHtml(record.design.summary)}</p>`);
      const agent = record.agent ? ` (${record.agent.product}, ${record.agent.model})` : '';
      parts.push(
        `<p>This summary was written by an AI agent${escapeHtml(agent)}. People approved the design it is taken from.</p>`,
      );
      parts.push(
        `<p>The technical design is the file ${escapeHtml(record.path)} of the repository ${escapeHtml(record.repository)}, approved with its pull request ${record.pullRequest}.</p>`,
      );
      const where = { run_ID: request.run.id, number: record.pullRequest };
      const pull = ((await cds.tx(() => SELECT.one.from(PAST).columns('url').where(where))) ??
        (await cds.tx(() => SELECT.one.from(LINKS).columns('url').where(where)))) as
        | { url: string }
        | undefined;
      if (pull) links.push({ name: `Design, pull request ${record.pullRequest}`, url: pull.url });
    }
    parts.push(
      `<p>Created by Enterprise Cloud Factory for the requirement ${escapeHtml(request.run.workItem.displayId)}, run ${escapeHtml(request.run.id)}.${request.accountable ? ` Accountable: ${escapeHtml(request.accountable)}.` : ''}</p>`,
    );
    if (this.settings.publicUrl) {
      links.push({
        name: 'Run in Enterprise Cloud Factory',
        url: `${this.settings.publicUrl.replace(/\/+$/, '')}/runs/${request.run.id}`,
      });
    }
    return { html: parts.join(''), links };
  }

  async execute(request: StepRequest): Promise<StepResult | 'accepted'> {
    const port = workItemPort();
    const writer = port?.writer;
    if (!port || !writer)
      return failed('Writing to Cloud ALM is switched off for this installation.');
    const ref = request.run.workItem;
    const done = (feature: FeatureRow | (LinkedFeature & { origin: string })): StepResult => ({
      outcome: 'succeeded',
      outputs: {
        feature: feature.displayId,
        featureId: 'feature' in feature ? feature.feature : feature.id,
      },
      summary:
        feature.origin === 'created'
          ? `Feature ${feature.displayId} created in Cloud ALM and linked to ${ref.displayId}.`
          : `The run works for the feature ${feature.displayId}, which ${feature.origin === 'named' ? 'a developer named' : feature.origin === 'itself' ? 'is its work item' : 'was linked to the requirement'}.`,
    });

    const known = await featureOfRun(request.run.id);
    if (known) return done(known);
    const by = { kind: 'system', id: 'run-engine' } as const;

    const detail = await port.readDetail(ref);
    if (!detail)
      return failed('Cloud ALM no longer has this work item, or does not show it to ECF.');
    // A run for a feature works for that feature.
    if (ref.kind === 'feature') {
      const itself: LinkedFeature = {
        id: ref.id,
        displayId: ref.displayId,
        title: detail.title,
        status: String(detail.item.fields.status ?? ''),
      };
      await keep(request.run.id, itself, 'itself', by, request.stage);
      return done({ ...itself, origin: 'itself' });
    }

    const linked = await port.featuresOf(ref);
    // The one an earlier run created for this requirement, or an earlier delivery of this step.
    const marker = featureMarker(ref.id);
    const own = await port.featureMarked(marker);
    if (own) {
      // Created by ECF, by a delivery of this step that did not get to note it.
      await cds.tx(() => expectAppearance({ kind: 'feature', id: own.id }));
      await writer.assignFeature(ref, own.id);
      await keep(request.run.id, own, 'created', by, request.stage);
      return done({ ...own, origin: 'created' });
    }
    if (linked.length > 1) {
      return failed(
        `${SEVERAL_FEATURES}: ${linked.map((feature) => feature.displayId).join(', ')}. A developer names the one this run works for.`,
      );
    }
    const [only] = linked;
    if (only) {
      await keep(request.run.id, only, 'taken', by, request.stage);
      return done({ ...only, origin: 'taken' });
    }

    const { html, links } = await this.description(request);
    const fields = detail.item.fields;
    const text = (value: unknown) => (typeof value === 'string' && value !== '' ? value : null);
    const created = await writer.createFeature({
      projectId: detail.item.projectId,
      title: detail.title,
      description: html,
      priority: typeof fields.priority === 'number' ? fields.priority : null,
      release: text(fields.release),
      scope: text(fields.scope),
      marker,
      links,
    });
    // The reader will see a new feature. It is ECF's own, and starts nothing (CALM-08).
    await cds.tx(() => expectAppearance({ kind: 'feature', id: created.id }));
    await writer.assignFeature(ref, created.id);
    await keep(request.run.id, created, 'created', by, request.stage);
    return done({ ...created, origin: 'created' });
  }
}

/**
 * Lets a developer name the feature a run works for, among those linked to its requirement.
 *
 * @param named The display id of the feature, such as `6-123`, or its id.
 * @returns Why it cannot be this feature, or nothing when it was noted.
 */
export async function nameFeatureOfRun(
  run: { ID: string; kind: 'task' | 'feature'; workItem: string; displayId: string; stage: string },
  named: string,
  person: string,
): Promise<string | undefined> {
  const port = workItemPort();
  if (!port) return 'No connection to Cloud ALM is configured.';
  const linked = await port.featuresOf({ kind: run.kind, id: run.workItem });
  const feature = linked.find((each) => each.displayId === named || each.id === named);
  if (!feature) {
    return `No feature "${named}" is linked to ${run.displayId}. Linked: ${linked.map((each) => each.displayId).join(', ') || 'none'}.`;
  }
  await keep(run.ID, feature, 'named', { kind: 'person', id: person }, run.stage);
  return undefined;
}

/**
 * Adds a link to the feature of a run, for example to the pull request of the code. A run
 * without a feature has nothing to add to, and a refusal of Cloud ALM stops nothing: the link is
 * a convenience, and the run records the pull request itself.
 */
export async function linkToFeatureOfRun(runId: string, link: WebLink): Promise<void> {
  const feature = await featureOfRun(runId);
  const writer = workItemPort()?.writer;
  if (!feature || !writer) return;
  try {
    await writer.ensureLink({ kind: 'feature', id: feature.feature }, link);
  } catch (error) {
    LOG.warn('a link could not be added to the feature of a run', {
      run: runId,
      feature: feature.displayId,
      reason: (error as Error).message.slice(0, 300),
    });
  }
}

/**
 * Sets the feature of a run to "in implementation": called once code of the run is on a
 * transport request. A feature that is there or further stays as it is.
 *
 * @returns What a person should know, or nothing when there is nothing to say.
 */
export async function startImplementationOfRun(
  runId: string,
  stage: string,
  transport: string,
): Promise<string | undefined> {
  const { UPDATE } = cds.ql;
  const feature = await featureOfRun(runId);
  const writer = workItemPort()?.writer;
  if (!feature || !writer) return undefined;
  // The reader will see the status as a change. It is ECF's own, and starts nothing (CALM-08).
  const status = writer.implementationStatus;
  const expected =
    status === undefined
      ? undefined
      : await cds.tx(() => expectWrite({ kind: 'feature', id: feature.feature }, 'status', status));
  let outcome: Awaited<ReturnType<typeof writer.startImplementation>>;
  let answered = true;
  try {
    outcome = await writer.startImplementation(feature.feature);
  } catch (error) {
    // Without an answer the status may be set all the same: the note of it stays.
    answered = false;
    outcome = { refused: (error as Error).message };
  }
  if (expected !== undefined && answered && outcome !== 'set') {
    // Not written: a person who sets this status next did it themselves.
    await cds
      .tx(() => withdrawExpectation(expected))
      .catch((error) => LOG.warn('an expected write could not be taken back', error));
  }
  if (outcome === 'already') return undefined;
  if (outcome === 'set') {
    await cds.tx(async () => {
      await UPDATE.entity(FEATURES)
        .set({ implementationAt: new Date().toISOString() })
        .where({ run_ID: runId });
      await recordAuditEvent({
        actor: { kind: 'system', id: 'run-engine' },
        action: 'run.feature-in-implementation',
        subject: { type: 'run', id: runId },
        details: { stage, feature: feature.feature, displayId: feature.displayId, transport },
      });
    });
    return `The feature ${feature.displayId} was set to "in implementation" in Cloud ALM: its code is on the transport request ${transport}.`;
  }
  const note = `The feature ${feature.displayId} could not be set to "in implementation" in Cloud ALM: ${outcome.refused.slice(0, 300)}`;
  await cds.tx(() =>
    UPDATE.entity(FEATURES)
      .set({ note: note.slice(0, 500) })
      .where({ run_ID: runId }),
  );
  LOG.warn(note, { run: runId });
  return note;
}
