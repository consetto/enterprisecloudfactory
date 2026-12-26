/**
 * The end-to-end run as a script (architecture, sections 10.1 and 10.5): one requirement, from
 * "Ready for Approval" in Cloud ALM to its code in the development system, on real systems.
 *
 * The script plays the people. It writes a requirement into Cloud ALM and asks for its review,
 * approves the requirement there, starts the stages a developer starts, approves and merges
 * the two pull requests in GitHub, and waits for ECF in between. Everything else ECF does. At the
 * end it checks what the run left behind, in ECF, in Cloud ALM, in GitHub and in the SAP system,
 * and says what it cost.
 *
 * It needs a running backend with all its connections (docs/development.md, "The end-to-end
 * run"), and for itself the connection to Cloud ALM, the `gh` command signed in as a person ECF
 * knows as a reviewer, and, to look into the SAP system, the connection to ARC-1:
 *
 *     node --env-file=<Cloud ALM> --env-file=<ARC-1> dev/end-to-end.ts --approve
 *
 *   --backend <url>       the backend, http://localhost:4004 when not given
 *   --project <id>        the Cloud ALM project; the only connected one when not given
 *   --approve             approve and merge the pull requests with the account of `gh`.
 *                         Without it the script prints their address and waits for a person.
 *   --read-through <name> the name under which this process knows the development system at
 *                         ARC-1 (ECF_ARC1_URL_<name>), when it differs from the name in ECF
 *   --minutes <n>         how long the run may take; 60 when not given
 *   --check <run id>      start nothing: check again what a run of this script left behind
 *
 * Every run costs money: four tasks for a model. It leaves a requirement and a feature in Cloud
 * ALM, two merged pull requests, and a class on a transport request in the development system.
 * The users it acts as in ECF are those of the development profile; this is for a test
 * installation.
 */
import { execFileSync } from 'node:child_process';
import { parseArgs } from 'node:util';
import { createCloudAlmClients } from '@ecf/adapter-cloud-alm';
import cds from '@sap/cds';
import { configuredConnection, createWorkItemPort } from '../srv/cloud-alm/connection.ts';
import { configuredSystems } from '../srv/systems/connection.ts';

const TEMPLATE = 'abap-feature';
const { values: options } = parseArgs({
  options: {
    backend: { type: 'string', default: 'http://localhost:4004' },
    project: { type: 'string' },
    approve: { type: 'boolean', default: false },
    'read-through': { type: 'string' },
    minutes: { type: 'string', default: '60' },
    check: { type: 'string' },
  },
});
const BACKEND = options.backend.replace(/\/+$/, '');
const deadline = Date.now() + Number(options.minutes) * 60_000;

const began = Date.now();
const say = (text: string) => {
  const seconds = Math.round((Date.now() - began) / 1000);
  console.log(
    `${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}  ${text}`,
  );
};
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
class Stop extends Error {}
const stop = (text: string): never => {
  throw new Stop(text);
};

/** Asks the backend as one of the users of the development profile. */
async function ecf<T>(user: string, path: string, body?: unknown): Promise<T> {
  const response = await fetch(`${BACKEND}/odata/v4/${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: {
      authorization: `Basic ${Buffer.from(`${user}:`).toString('base64')}`,
      'content-type': 'application/json',
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  if (!response.ok) {
    throw new Stop(`ECF answered ${response.status} to ${path}: ${text.slice(0, 500)}`);
  }
  return (text === '' ? undefined : JSON.parse(text)) as T;
}
const list = async <T>(user: string, path: string) => (await ecf<{ value: T[] }>(user, path)).value;

const gh = (...args: string[]) =>
  execFileSync('gh', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

interface Project {
  ID: string;
  name: string;
  repository: string | null;
  branch: string | null;
  sapSystem: string | null;
}
interface Run {
  ID: string;
  status: string;
  stage: string;
  round: number;
  step: string | null;
  endReason: string | null;
  endDetail: string | null;
}
interface PullRequestOfRun {
  number: number;
  url: string;
  state: string;
  note: string | null;
}

/** Puts back what the script changed in the set-up of the installation. */
let restore: (() => Promise<void>) | undefined;

/** What is checked at the end, each with what was found. */
const checks: { what: string; ok: boolean; found: string }[] = [];
const check = (what: string, ok: boolean, found: string) => checks.push({ what, ok, found });

async function main(): Promise<void> {
  // What must be there before anything is written.
  const ready = await fetch(`${BACKEND}/ready`).catch(() => undefined);
  if (ready?.status !== 200) stop(`No backend is ready at ${BACKEND}.`);
  const connection = configuredConnection();
  if (!connection) return stop('No connection to Cloud ALM is configured for the script.');
  const cloudAlm = createCloudAlmClients(connection, { create: true, update: true });
  // The script writes to Cloud ALM as the people it plays, and looks for what ECF wrote there.
  (cds.env as unknown as { ecf: { cloudAlm?: { write: boolean } } }).ecf = {
    cloudAlm: { write: true },
  };
  const port = createWorkItemPort(connection);

  const projects = (await list<Project>('system-admin', 'admin/Projects')).filter(
    (each) => options.project === undefined || each.ID === options.project,
  );
  const [project] = projects;
  if (!project || projects.length > 1) {
    return stop(`${projects.length} connected projects match. Name one with --project.`);
  }
  if (!project.repository || !project.sapSystem) {
    return stop(`The project ${project.name} needs a repository and a development system.`);
  }
  const repository = project.repository;
  if (options.approve) {
    const login = gh('api', 'user', '--jq', '.login');
    const accounts = await list<{ login: string; roles: string }>(
      'system-admin',
      'admin/GitAccounts',
    );
    if (!accounts.some((each) => each.login === login && each.roles.includes('Reviewer'))) {
      return stop(`ECF does not know the GitHub account ${login} as a reviewer (mapGitAccount).`);
    }
  }
  say(
    `Project ${project.name}, repository ${repository} (${project.branch ?? 'default branch'}), development system ${project.sapSystem}`,
  );

  /** Carries a new requirement through the process, and returns the run it got. */
  const drive = async () => {
    // The template of the first milestone, for requirements of this project. One template at a
    // time matches a work item: another one that is active gives way, and is active again when
    // the script ends.
    const active = await list<{ ID: string; template: string; project_ID: string; object: string }>(
      'process-admin',
      'template/Activations?$filter=active eq true',
    );
    const before = active.find(
      (each) => each.project_ID === project.ID && each.object === 'requirement',
    );
    if (before?.template !== TEMPLATE) {
      if (before) {
        await ecf('process-admin', `template/Activations(${before.ID})/deactivate`, {});
        restore = async () => {
          const mine = (
            await list<{ ID: string; template: string; project_ID: string }>(
              'process-admin',
              'template/Activations?$filter=active eq true',
            )
          ).find((each) => each.project_ID === project.ID && each.template === TEMPLATE);
          if (mine) await ecf('process-admin', `template/Activations(${mine.ID})/deactivate`, {});
          await ecf('process-admin', 'template/activate', {
            project: project.ID,
            template: before.template,
          });
          say(`Activated the template ${before.template} again`);
        };
      }
      await ecf('process-admin', 'template/activate', { project: project.ID, template: TEMPLATE });
      say(`Activated the template ${TEMPLATE}${before ? ` in place of ${before.template}` : ''}`);
    }

    // A requirement nobody has asked for before: a class of its own name.
    const stamp = Math.floor(Date.now() / 60_000)
      .toString(36)
      .toUpperCase();
    const className = `ZCL_ECF_E2E_${stamp}`;
    const created = (await cloudAlm.create('tasks', 'tasks', {
      projectId: project.ID,
      type: 'CALMREQU',
      title: `ECF end-to-end ${stamp}: check digit of a customer number (safe to delete)`,
      description: [
        '<p>Test requirement of the end-to-end run of Enterprise Cloud Factory. Safe to delete.</p>',
        '<p>As a clerk in customer service I want customer numbers to carry a check digit, so that a mistyped number is noticed.</p>',
        '<p><strong>Acceptance criteria</strong></p>',
        '<ol>',
        `<li>A new class ${className} has a public static method COMPUTE that takes a number as a character string of 1 to 20 digits and returns its check digit, 0 to 9, calculated by the Luhn algorithm (modulo 10).</li>`,
        '<li>The class has a public static method IS_VALID that takes a number whose last digit is the check digit and returns whether it is correct.</li>',
        '<li>A string that is empty, longer than 20 characters or contains anything but digits raises an exception of the class CX_PARAMETER_INVALID_RANGE.</li>',
        '<li>The class stands alone: it uses no other custom class and no database table.</li>',
        '<li>Each of these criteria has a unit test, among them the number 7992739871 with the check digit 3.</li>',
        '</ol>',
      ].join(''),
    })) as { id: string; displayId: string };
    const item = { kind: 'task' as const, id: created.id, displayId: created.displayId };
    // In the status that allows a deployment, as a person sets it when work begins.
    await cloudAlm.updateOData('tasks', 'tasks', item.id, { status: 'CIPREQUINP' });
    say(`Requirement ${item.displayId} written to Cloud ALM, for the class ${className}`);

    const until = async <T>(
      what: string,
      probe: () => Promise<T | undefined | false>,
    ): Promise<T> => {
      for (;;) {
        const found = await probe();
        if (found !== undefined && found !== false) return found;
        if (Date.now() > deadline) stop(`Waited in vain for ${what}.`);
        await pause(5000);
      }
    };
    // ECF starts nothing for what it sees for the first time: it has to have read the requirement.
    await until(
      'ECF to read the requirement',
      async () => (await list('viewer', `run/Requirements?$filter=ID eq '${item.id}'`)).length > 0,
    );
    await cloudAlm.updateOData('tasks', 'tasks', item.id, { approvalState: 'READY_4_APPR' });
    say('Requirement set to "Ready for Approval"');
    const runOf = async () =>
      (
        await list<Run>(
          'viewer',
          `run/Runs?$filter=workItem eq '${item.id}'&$orderby=startedAt desc`,
        )
      )[0];
    const started = await until('the run', runOf);
    say(`Run ${started.ID} started: ${BACKEND}/runs/${started.ID}`);

    // The people, while ECF works.
    let seen = '';
    let approvedInCloudAlm = false;
    const handled = new Set<number>();
    let run = started;
    for (;;) {
      run = (await runOf()) ?? run;
      const now = `${run.status} in ${run.stage}${run.step ? `, step ${run.step}` : ''}, round ${run.round}`;
      if (now !== seen) say(`  ${now}`);
      seen = now;
      if (run.status === 'completed' || run.status === 'stopped') break;
      if (run.status === 'failed') {
        const [failed] = await list<{ step: string; reason: string }>(
          'viewer',
          `run/Steps?$filter=run_ID eq ${run.ID} and state eq 'failed'&$orderby=dispatchedAt desc&$top=1`,
        );
        stop(
          `The run failed at ${failed?.step ?? run.stage}: ${failed?.reason ?? run.endDetail ?? 'no reason noted'}`,
        );
      }
      if (Date.now() > deadline)
        stop(`The run did not end in ${options.minutes} minutes. It is ${now}.`);

      if (run.status === 'awaiting-start') {
        await ecf('developer', `run/Runs(${run.ID})/startStage`, {});
        say(`  A developer started the stage ${run.stage}`);
      } else if (run.status === 'awaiting-decision' && run.stage === 'requirement-review') {
        if (!approvedInCloudAlm) {
          await cloudAlm.updateOData('tasks', 'tasks', item.id, { approvalState: 'APPROVED' });
          approvedInCloudAlm = true;
          say('  Requirement approved in Cloud ALM');
        }
      } else if (run.status === 'awaiting-decision') {
        const [pull] = await list<PullRequestOfRun>(
          'viewer',
          `run/PullRequests?$filter=run_ID eq ${run.ID}`,
        );
        if (pull && !handled.has(pull.number)) {
          handled.add(pull.number);
          if (options.approve) {
            gh('pr', 'review', String(pull.number), '-R', repository, '--approve');
            gh('pr', 'merge', String(pull.number), '-R', repository, '--merge');
            say(`  Pull request ${pull.number} approved and merged: ${pull.url}`);
          } else {
            say(`  Waiting for a person to approve and merge ${pull.url}`);
          }
        }
      }
      await pause(5000);
    }
    say(
      `The run ended: ${run.status}${run.endReason ? `, ${run.endReason}` : ''}${run.endDetail ? `, ${run.endDetail}` : ''}`,
    );
    return { run, item, className };
  };

  /** A run this script drove before, to check again what it left behind. */
  const finished = async (id: string) => {
    const run = await ecf<Run & { workItem: string; displayId: string }>(
      'viewer',
      `run/Runs(${id})`,
    );
    const item = { kind: 'task' as const, id: run.workItem, displayId: run.displayId };
    const title = (await port.readDetail(item))?.title ?? '';
    const stamp = /^ECF end-to-end (\w+):/.exec(title)?.[1];
    if (!stamp) return stop(`The run ${id} is for "${title}", which this script did not write.`);
    say(`Run ${run.ID} for ${item.displayId}: ${run.status}`);
    return { run, item, className: `ZCL_ECF_E2E_${stamp}` };
  };

  const { run, item, className } =
    options.check === undefined ? await drive() : await finished(options.check);

  // What the run left behind (architecture, section 10.5).
  const of = `$filter=run_ID eq ${run.ID}`;
  check('The run completed', run.status === 'completed', `${run.status} ${run.endReason ?? ''}`);

  const verified = await ecf<{ intact: boolean; verified: string }>('auditor', 'audit/verify', {});
  check('The audit record verifies', verified.intact === true, `${verified.verified} events`);

  const decisions = await list<{ stage: string; outcome: string; channel: string; person: string }>(
    'viewer',
    `run/Decisions?${of}&$orderby=time`,
  );
  check(
    'People decided three times: the requirement in Cloud ALM, the design and the code in pull requests',
    decisions.filter((each) => each.outcome === 'approved').length >= 3 &&
      decisions.some((each) => each.channel === 'cloud-alm') &&
      decisions.filter((each) => each.channel === 'pull-request').length >= 2,
    decisions
      .map((each) => `${each.stage}: ${each.outcome} by ${each.person} (${each.channel})`)
      .join('; '),
  );

  const artifacts = await list<{
    kind: string;
    aiGenerated: boolean;
    invocation_ID: string | null;
  }>('viewer', `run/Artifacts?${of}&$select=kind,aiGenerated,invocation_ID`);
  const kinds = [...new Set(artifacts.map((each) => each.kind))].sort();
  const wanted = [
    'code-change',
    'code-review',
    'design',
    'offline-check',
    'requirement-review',
    'system-check',
  ];
  check(
    'The run keeps every result: review, design, code, checks, code review, system check',
    wanted.every((kind) => kinds.includes(kind)),
    kinds.join(', '),
  );
  const unmarked = artifacts.filter((each) => each.aiGenerated && each.invocation_ID === null);
  check(
    'Every result of an agent names the call it came from',
    artifacts.some((each) => each.aiGenerated) && unmarked.length === 0,
    `${artifacts.filter((each) => each.aiGenerated).length} of an agent, ${unmarked.length} without its call`,
  );

  const calls = await list<{
    step: string;
    model: string;
    cost: number | string | null;
    outcome: string;
  }>('viewer', `run/AgentCalls?${of}`);
  const cost = calls.reduce((sum, each) => sum + Number(each.cost ?? 0), 0);

  const pulls = await list<{ number: number; stage: string; url: string }>(
    'viewer',
    `run/PastPullRequests?${of}`,
  );
  const current = await list<PullRequestOfRun>('viewer', `run/PullRequests?${of}`);
  const numbers = [...pulls.map((each) => each.number), ...current.map((each) => each.number)];
  const merged = numbers.map(
    (number) =>
      JSON.parse(
        gh(
          'pr',
          'view',
          String(number),
          '-R',
          repository,
          '--json',
          'number,state,baseRefName,statusCheckRollup',
        ),
      ) as {
        number: number;
        state: string;
        baseRefName: string;
        statusCheckRollup: {
          name?: string;
          context?: string;
          conclusion?: string;
          state?: string;
        }[];
      },
  );
  check(
    'Two pull requests, both merged into the governing branch',
    merged.length === 2 && merged.every((each) => each.state === 'MERGED'),
    merged.map((each) => `${each.number} ${each.state} into ${each.baseRefName}`).join('; '),
  );
  // The pull request of the code is the one that was not set aside after the design stage.
  const codeNumber = pulls.find((each) => each.stage !== 'design')?.number ?? current[0]?.number;
  const shown = (merged.find((each) => each.number === codeNumber)?.statusCheckRollup ?? []).map(
    (each) =>
      `${each.name ?? each.context}: ${(each.conclusion ?? each.state ?? '').toLowerCase()}`,
  );

  check(
    'The pull request of the code shows the checks of ECF, all passed',
    ['ECF offline check', 'ECF code review', 'ECF system check'].every((name) =>
      shown.some((each) => each === `${name}: success`),
    ),
    shown.join('; '),
  );

  const detail = await port.readDetail(item);
  const fields = (detail?.item.fields ?? {}) as { approvalState?: string; tags?: string[] };
  check(
    'The requirement is approved in Cloud ALM',
    fields.approvalState === 'APPROVED',
    String(fields.approvalState),
  );
  const entry = await port.writer?.findComment(item, run.ID);
  check(
    'The requirement carries the review of ECF as a comment',
    entry !== undefined,
    entry ?? 'none',
  );
  check(
    'The requirement links to the run',
    (detail?.links ?? []).some((link) => link.url.includes(run.ID)),
    (detail?.links ?? []).map((link) => link.name).join(', '),
  );
  const features = await port.featuresOf(item);
  check(
    'One feature is linked to the requirement, and it is in implementation',
    features.length === 1 &&
      features[0]?.status !== 'CREATED' &&
      features[0]?.status !== 'NOT_PLANNED',
    features.map((each) => `${each.displayId} ${each.status}`).join('; '),
  );

  const deployments = await list<{
    system: string;
    outcome: string;
    checks: string;
    transport: string | null;
    commit: string;
  }>('viewer', `run/Deployments?${of}&$orderby=endedAt desc`);
  const [delivered] = deployments.filter((each) => each.system === project.sapSystem);
  check(
    'The approved commit was deployed to the development system, on a transport request, and its checks passed',
    delivered?.outcome === 'deployed' && delivered.checks === 'passed' && !!delivered.transport,
    delivered
      ? `${delivered.outcome}, checks ${delivered.checks}, transport request ${delivered.transport}`
      : 'no deployment',
  );
  const objects = await list<{ type: string; name: string; change: string }>(
    'viewer',
    `run/DeployedObjects?${of}`,
  );
  check(
    `ECF notes the class ${className} as deployed by the run`,
    objects.some((each) => each.name === className),
    objects.map((each) => `${each.type} ${each.name} ${each.change}`).join('; '),
  );
  const system = configuredSystems().get(options['read-through'] ?? project.sapSystem);
  if (system) {
    const session = await system.open();
    try {
      const source = await session.source({ type: 'CLAS', name: className }, 'main');
      check(
        `The SAP system holds the class ${className}`,
        source?.toUpperCase().includes(className) === true,
        source === null ? 'not there' : `${source.split('\n').length} lines`,
      );
    } finally {
      await session.close();
    }
  } else {
    check(
      `The SAP system holds the class ${className}`,
      false,
      'not looked at: the script has no connection to ARC-1',
    );
  }

  console.log(`\nRun ${run.ID} for ${item.displayId}: ${BACKEND}/runs/${run.ID}`);
  for (const each of checks)
    console.log(`${each.ok ? '  ok  ' : '  FAIL'} ${each.what}\n         ${each.found}`);
  console.log(
    `\n${calls.length} calls of agents, ${cost.toFixed(2)} US dollars: ${calls
      .map((each) => `${each.step} ${Number(each.cost ?? 0).toFixed(2)}`)
      .join(', ')}`,
  );
  console.log(`${Math.round((Date.now() - began) / 60_000)} minutes.`);
  if (checks.some((each) => !each.ok)) stop('The run did not leave behind what it should.');
}

try {
  await main();
  console.log('\nThe end-to-end run passed.');
} catch (error) {
  console.error(`\n${error instanceof Stop ? error.message : (error as Error).stack}`);
  process.exitCode = 1;
} finally {
  await restore?.().catch((error: Error) =>
    console.error(
      `The template that was active before could not be activated again: ${error.message}`,
    ),
  );
}
