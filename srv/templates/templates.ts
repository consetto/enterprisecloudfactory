/**
 * Loading, checking and activating process templates (requirements TPL-01 to TPL-03, TPL-14).
 *
 * A template is loaded from its source, read against the published schema, checked by the core
 * domain, and stored as a version that never changes again. Activating puts one version in use
 * for the work items of one kind in one project.
 */
import { createHash } from 'node:crypto';
import {
  canonicalJson,
  executorKey,
  type JsonValue,
  type ResultDefinition,
  type Stage,
  type Step,
  type Template,
  validateTemplate,
} from '@ecf/core';
import { type LocatedProblem, readTemplate } from '@ecf/template-schema';
import cds from '@sap/cds';
import { recordAuditEvent } from '../audit/audit-store.ts';
import { stepExecutor, stepExecutors } from '../ports.ts';
import type { TemplateSource } from './source.ts';

const PROJECTS = 'ecf.Projects';
const REVISIONS = 'ecf.TemplateRevisions';
const FILES = 'ecf.TemplateFiles';
const ACTIVATIONS = 'ecf.TemplateActivations';

/** A request that cannot be carried out as asked; `status` is the HTTP status it deserves. */
export class TemplateError extends Error {
  override readonly name = 'TemplateError';
  readonly status: number;
  readonly problems: readonly LocatedProblem[];

  constructor(status: number, message: string, problems: readonly LocatedProblem[] = []) {
    super(message);
    this.status = status;
    this.problems = problems;
  }
}

/** A template as loaded, with everything that was found about it. */
export interface CheckedTemplate {
  /** The template, when the file has the shape of one. */
  readonly template?: Template;
  readonly problems: readonly LocatedProblem[];
  readonly notices: readonly string[];
  readonly location: string;
  readonly text: string;
  /** The files the template refers to, by path. */
  readonly files: ReadonlyMap<string, string>;
  /** The fingerprint of the template and its files: the version. */
  readonly revision: string;
}

const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');

const NAMES: Record<string, string> = {
  'agent:backend': 'agent steps in the backend',
  'agent:runner': 'agent steps in the runner',
  check: 'check steps',
  pipeline: 'pipeline steps',
  'cloud-alm': 'Cloud ALM steps',
  notification: 'notification steps',
};

/** What this installation says about a step: whether something can run it as written. */
function stepProblems(step: Step, stage: Stage): readonly string[] {
  const key = executorKey(step);
  const executor = stepExecutor(key);
  if (!executor) {
    return [
      `Nothing is installed that runs ${NAMES[key] ?? key}, so step "${step.id}" cannot run.`,
    ];
  }
  return executor.problems(step, stage);
}

function installedResults(): Record<string, ResultDefinition> {
  const results: Record<string, ResultDefinition> = {};
  for (const executor of stepExecutors().values()) Object.assign(results, executor.results);
  return results;
}

/** The files a template refers to: the roles, criteria and knowledge of its agent steps. */
function referencedFiles(template: Template): string[] {
  const paths = template.stages.flatMap((stage) =>
    (stage.steps ?? []).flatMap((step) =>
      step.type === 'agent'
        ? [
            step.role,
            ...(step.criteria === undefined ? [] : [step.criteria]),
            ...(step.knowledge ?? []),
          ]
        : [],
    ),
  );
  return [...new Set(paths)].sort();
}

/**
 * Loads a template from its source and checks it completely.
 *
 * @returns Nothing when the source has no template of this name.
 */
export async function checkTemplate(
  source: TemplateSource,
  name: string,
): Promise<CheckedTemplate | undefined> {
  const loaded = await source.load(name);
  if (!loaded) return undefined;
  const read = readTemplate(loaded.text);
  const files = new Map<string, string>();
  const base = { location: loaded.location, text: loaded.text, files };
  if (!read.template) {
    return { ...base, problems: read.problems, notices: [], revision: sha256(loaded.text) };
  }
  const { template } = read;

  for (const path of referencedFiles(template)) {
    // A path that leaves the folder is refused by the check below; the source refuses it too.
    const content = await loaded.file(path).catch(() => undefined);
    if (content !== undefined) files.set(path, content);
  }
  const checked = validateTemplate(template, {
    stepProblems,
    results: installedResults(),
    fileExists: (path) => files.has(path),
  });
  const problems: LocatedProblem[] = checked.problems.map((problem) => {
    const line = read.locate(problem.path);
    return line === undefined ? problem : { ...problem, line };
  });
  if (template.id !== name) {
    problems.unshift({
      path: ['id'],
      message: `The template is called "${template.id}" but lies in the folder "${name}". Both must be the same.`,
      ...(read.locate(['id']) === undefined ? {} : { line: read.locate(['id']) as number }),
    });
  }
  const revision = sha256(
    canonicalJson({
      template: sha256(loaded.text),
      files: Object.fromEntries([...files].map(([path, content]) => [path, sha256(content)])),
    }),
  );
  return { ...base, template, problems, notices: checked.notices, revision };
}

export interface ActivationRow {
  ID: string;
  project_ID: string;
  revision_ID: string;
  template: string;
  object: string;
  active: boolean;
  activatedAt: string;
  activatedBy: string;
  note: string | null;
}

interface RevisionRow {
  ID: string;
  template: string;
  revision: string;
  parsed: string;
  notices: string;
}

async function inTransaction<T>(work: () => Promise<T>): Promise<T> {
  const context = cds.context as { tx?: unknown } | undefined;
  return context?.tx ? work() : cds.tx(work);
}

const activeKey = (projectId: string, object: string) => `${projectId}:${object}`;

/**
 * Puts a template in use for a project (TPL-03).
 *
 * The version loaded now is the one that is activated. A newer version of the template that is
 * already active takes its place for new runs; runs that have started stay on their version
 * (TPL-02). Another template for the same kind of work item is refused: two templates must never
 * match the same work item.
 */
export async function activateTemplate(
  source: TemplateSource,
  projectId: string,
  name: string,
  person: string,
  /** What stands against the template in this project, beyond the template itself. */
  inProject: (
    template: Template,
  ) => Promise<{ problems: string[]; note: string | null }> = async () => ({
    problems: [],
    note: null,
  }),
): Promise<{ activation: ActivationRow; notices: readonly string[] }> {
  // Read and checked before any transaction is open: a source can be slow.
  const checked = await checkTemplate(source, name);
  if (!checked) throw new TemplateError(404, `There is no template called "${name}".`);
  const { template } = checked;
  if (!template || checked.problems.length > 0) {
    const count = checked.problems.length;
    throw new TemplateError(
      400,
      `The template has ${count === 1 ? 'a problem' : `${count} problems`} and was not activated.`,
      checked.problems,
    );
  }
  const found = await inProject(template);
  if (found.problems.length > 0) {
    throw new TemplateError(
      409,
      'The template cannot be used in this project as it is, and was not activated.',
      found.problems.map((message) => ({ path: [], message })),
    );
  }

  return inTransaction(async () => {
    const { SELECT, INSERT, UPDATE } = cds.ql;
    // The project row is what activations of one project wait for each other on.
    const project = (await SELECT.one.from(PROJECTS).where({ ID: projectId }).forUpdate()) as
      | { ID: string; active: boolean }
      | undefined;
    if (!project?.active) throw new TemplateError(404, 'This project is not connected.');

    const now = new Date().toISOString();
    const object = template.start.workItem;
    const current = (await SELECT.one
      .from(ACTIVATIONS)
      .where({ activeKey: activeKey(projectId, object) })) as ActivationRow | undefined;
    if (current && current.template !== template.id) {
      throw new TemplateError(
        409,
        `The template "${current.template}" is active for the ${object}s of this project. Deactivate it first: two templates must not match the same work item.`,
      );
    }

    let revision = (await SELECT.one
      .from(REVISIONS)
      .where({ template: template.id, revision: checked.revision })) as RevisionRow | undefined;
    if (current && revision && current.revision_ID === revision.ID) {
      throw new TemplateError(409, 'This version of the template is already active.');
    }
    if (!revision) {
      const ID = cds.utils.uuid();
      await INSERT.into(REVISIONS).entries({
        ID,
        template: template.id,
        name: template.name,
        source: source.kind,
        location: checked.location,
        revision: checked.revision,
        schemaVersion: template.schema,
        content: checked.text,
        parsed: canonicalJson(template as unknown as JsonValue),
        notices: canonicalJson([...checked.notices]),
        loadedAt: now,
        loadedBy: person,
      });
      for (const [path, content] of checked.files) {
        await INSERT.into(FILES).entries({ revision_ID: ID, path, content, hash: sha256(content) });
      }
      revision = (await SELECT.one.from(REVISIONS).where({ ID })) as RevisionRow;
    }

    if (current) {
      await UPDATE.entity(ACTIVATIONS)
        .set({ active: false, activeKey: null, deactivatedAt: now, deactivatedBy: person })
        .where({ ID: current.ID });
    }
    const ID = cds.utils.uuid();
    await INSERT.into(ACTIVATIONS).entries({
      ID,
      project_ID: projectId,
      revision_ID: revision.ID,
      template: template.id,
      object,
      active: true,
      activatedAt: now,
      activatedBy: person,
      note: found.note,
      activeKey: activeKey(projectId, object),
    });
    await recordAuditEvent({
      actor: { kind: 'person', id: person },
      action: 'template.activated',
      subject: { type: 'project', id: projectId },
      details: {
        template: template.id,
        revision: checked.revision,
        object,
        replaces: current ? current.revision_ID : null,
        notices: [...checked.notices],
        source: source.kind,
        note: found.note,
      },
    });
    const activation = (await SELECT.one.from(ACTIVATIONS).where({ ID })) as ActivationRow;
    return { activation, notices: checked.notices };
  });
}

/** Takes a template out of use. Runs that have started go on; no new run starts. */
export async function deactivateTemplate(
  activationId: string,
  person: string,
): Promise<ActivationRow> {
  return inTransaction(async () => {
    const { SELECT, UPDATE } = cds.ql;
    const current = (await SELECT.one.from(ACTIVATIONS).where({ ID: activationId }).forUpdate()) as
      | ActivationRow
      | undefined;
    if (!current) throw new TemplateError(404, 'There is no such activation.');
    if (!current.active) throw new TemplateError(409, 'This activation has already ended.');
    await UPDATE.entity(ACTIVATIONS)
      .set({
        active: false,
        activeKey: null,
        deactivatedAt: new Date().toISOString(),
        deactivatedBy: person,
      })
      .where({ ID: activationId });
    await recordAuditEvent({
      actor: { kind: 'person', id: person },
      action: 'template.deactivated',
      subject: { type: 'project', id: current.project_ID },
      details: { template: current.template, object: current.object },
    });
    return (await SELECT.one.from(ACTIVATIONS).where({ ID: activationId })) as ActivationRow;
  });
}

const parsedTemplates = new Map<string, Template>();

/** The template of a stored version. Versions never change, so they are read once per process. */
export async function templateOfRevision(revisionId: string): Promise<Template> {
  const known = parsedTemplates.get(revisionId);
  if (known) return known;
  const row = (await cds.ql.SELECT.one
    .from(REVISIONS)
    .columns('parsed')
    .where({ ID: revisionId })) as { parsed: string } | undefined;
  if (!row) throw new Error(`template version ${revisionId} is not stored`);
  const template = JSON.parse(row.parsed) as Template;
  parsedTemplates.set(revisionId, template);
  return template;
}

/** A file of a stored template version, as it was when the version was loaded. */
export async function fileOfRevision(
  revisionId: string,
  path: string,
): Promise<string | undefined> {
  const row = (await cds.ql.SELECT.one
    .from(FILES)
    .columns('content')
    .where({ revision_ID: revisionId, path })) as { content: string } | undefined;
  return row?.content;
}
