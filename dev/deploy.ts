/**
 * Deploys the difference between two folders of abapGit files to a configured SAP system, and
 * prints the report. For development, until revisions come from the git provider.
 *
 *   node dev/deploy.ts --system A4H --root-package '$ECF_T1' --head <folder> [--base <folder>]
 *                      [--transport <request> | --new-request <description>]
 *                      [--software-component <name>] [--transport-layer <layer>]
 *                      [--atc] [--atc-variant <variant>] [--plan] [--trace]
 *
 * Without `--base` the whole of `--head` is deployed. `--software-component` and
 * `--transport-layer` say how a package is set up that the deployment creates; without them it
 * is a local one. `--new-request` creates a transport request first, for the root package or,
 * where that does not exist yet, for the transport layer, and deploys with it. `--plan` prints what would be written and
 * touches nothing. `--trace` writes every operation on the system and how it ended to the error
 * output, without sources. The system is one of those the environment configures for deployment
 * (srv/systems/connection.ts). The command ends with 0 when the system is as the files say, with
 * 1 when the deployment was refused or failed, and with 2 when it was called wrongly.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { parseArgs } from 'node:util';
import { deploy, planDeployment } from '@ecf/abap-deploy';
import { changesBetween, type Repository, readRepository, SETTINGS_FILE } from '@ecf/abapgit';
import { configuredDeploymentTargets } from '../srv/systems/connection.ts';

function filesOf(root: string): Map<string, string> {
  const files = new Map<string, string>();
  const walk = (folder: string) => {
    for (const name of readdirSync(folder)) {
      if (name === '.git' || name === 'node_modules') continue;
      const path = join(folder, name);
      if (statSync(path).isDirectory()) walk(path);
      else files.set(relative(root, path).split(sep).join('/'), readFileSync(path, 'utf8'));
    }
  };
  walk(root);
  return files;
}

const usage = (message: string): never => {
  console.error(`${message}\nSee the head of dev/deploy.ts for how to call it.`);
  process.exit(2);
};

const { values } = parseArgs({
  options: {
    system: { type: 'string' },
    'root-package': { type: 'string' },
    head: { type: 'string' },
    base: { type: 'string' },
    transport: { type: 'string' },
    'new-request': { type: 'string' },
    'software-component': { type: 'string' },
    'transport-layer': { type: 'string' },
    atc: { type: 'boolean' },
    'atc-variant': { type: 'string' },
    plan: { type: 'boolean' },
    trace: { type: 'boolean' },
  },
});
const systemName = values.system ?? usage('--system is missing.');
const rootPackage = values['root-package'] ?? usage('--root-package is missing.');
const headFolder = values.head ?? usage('--head is missing.');

const head = readRepository(filesOf(headFolder), { rootPackage });
const base: Repository = values.base
  ? readRepository(filesOf(values.base), { rootPackage })
  : // Nothing but the settings: everything in the head is new.
    readRepository(new Map([[SETTINGS_FILE, filesOf(headFolder).get(SETTINGS_FILE) ?? '']]), {
      rootPackage,
    });

const planned = planDeployment(changesBetween(base, head), head);
if ('problems' in planned) {
  console.log(JSON.stringify({ outcome: 'refused', problems: planned.problems }, null, 2));
  process.exit(1);
}
if (values.plan) {
  console.log(
    JSON.stringify(
      {
        writes: planned.plan.writes.map(
          (object) => `${object.type} ${object.name} in ${object.package}`,
        ),
        deletions: planned.plan.deletions.map((ref) => `${ref.type} ${ref.name}`),
        notes: planned.plan.notes,
      },
      null,
      2,
    ),
  );
  process.exit(0);
}

const { targets, problems } = configuredDeploymentTargets();
const target = targets.get(systemName);
if (!target) {
  usage(
    [`ECF may not deploy to a system named ${systemName}.`, ...problems].join('\n') +
      `\nConfigured for deployment: ${[...targets.keys()].join(', ') || 'none'}.`,
  );
  throw new Error('unreachable');
}

const opened = await target.system.open();
/** The session, with every operation and how it ended written to the error output. */
const traced = new Proxy(opened, {
  get(session, property) {
    const operation = session[property as keyof typeof session] as unknown;
    if (typeof operation !== 'function' || property === 'close') return operation;
    return async (...input: unknown[]) => {
      const started = Date.now();
      const about = input
        .map((value) => {
          if (Array.isArray(value)) return `${value.length} objects`;
          const ref = value as { type?: string; name?: string; part?: string } | undefined;
          if (ref?.type && ref.name) return `${ref.type} ${ref.name}`;
          return ref?.part ?? (typeof value === 'string' ? value : '');
        })
        .filter((piece) => piece !== '')
        .join(' ');
      try {
        const result = await (operation as (...values: unknown[]) => Promise<unknown>).apply(
          session,
          input,
        );
        const outcome = result as { ok?: boolean; message?: string; exists?: boolean } | null;
        const ended =
          outcome?.ok === false
            ? `refused: ${outcome.message?.replace(/\s+/g, ' ').slice(0, 300)}`
            : outcome?.exists === false
              ? 'not there'
              : 'ok';
        console.error(`  ${String(property)} ${about}: ${ended} (${Date.now() - started} ms)`);
        return result;
      } catch (error) {
        console.error(`  ${String(property)} ${about}: threw ${(error as Error).message}`);
        throw error;
      }
    };
  },
});
const session = values.trace ? traced : opened;
try {
  let transport = values.transport;
  if (values['new-request']) {
    const exists = (await session.state({ type: 'DEVC', name: rootPackage })).exists;
    const made = await session.createRequest({
      description: values['new-request'],
      ...(exists
        ? { package: rootPackage }
        : values['transport-layer']
          ? { transportLayer: values['transport-layer'] }
          : {}),
    });
    if (!made.ok) {
      console.error(`The transport request could not be created: ${made.message}`);
      process.exit(1);
    }
    transport = made.request.id;
    console.error(
      `Transport request ${made.request.id} created, ${made.request.target ? `with the target ${made.request.target}` : 'without a target'}.`,
    );
  }
  const started = Date.now();
  const report = await deploy(planned.plan, session, {
    ...(transport ? { transport } : {}),
    ...(values['software-component'] || values['transport-layer']
      ? {
          newPackages: {
            ...(values['software-component']
              ? { softwareComponent: values['software-component'] }
              : {}),
            ...(values['transport-layer'] ? { transportLayer: values['transport-layer'] } : {}),
          },
        }
      : {}),
    checks: {
      atc: values['atc-variant'] ? { variant: values['atc-variant'] } : values.atc === true,
    },
  });
  console.log(
    JSON.stringify(
      { system: systemName, role: target.role, seconds: (Date.now() - started) / 1000, ...report },
      null,
      2,
    ),
  );
  process.exitCode = report.outcome === 'deployed' || report.outcome === 'unchanged' ? 0 : 1;
} finally {
  await session.close();
}
