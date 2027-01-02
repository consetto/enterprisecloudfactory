import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
/** The pipelines ECF delivers to the repositories of projects, and the one of ECF itself. */
const FOLDERS = ['runner/github/workflows', '.github/workflows'];
/** The pipelines ECF delivers, and what their jobs install: a folder with a lockfile for each. */
const DELIVERED = 'runner/github/workflows';
const TOOLS = 'runner/github/tools';

interface Step {
  readonly name?: string;
  readonly run?: string;
  readonly env?: Readonly<Record<string, string>>;
}
interface Pipeline {
  readonly on?: {
    readonly workflow_call?: { readonly secrets?: Readonly<Record<string, unknown>> };
  };
  readonly jobs: Readonly<
    Record<string, { environment?: string; secrets?: unknown; steps?: readonly Step[] }>
  >;
}
const pipeline = (file: string) =>
  parse(readFileSync(path.join(root, DELIVERED, file), 'utf8')) as Pipeline;

describe('the pipelines', () => {
  it('name every action of others by its commit, in the pipelines ECF delivers and in its own', () => {
    const used: string[] = [];
    const moving: string[] = [];
    for (const folder of FOLDERS) {
      for (const file of readdirSync(path.join(root, folder))) {
        const text = readFileSync(path.join(root, folder, file), 'utf8');
        for (const [, action, version] of text.matchAll(/^\s*-?\s*uses:\s*([^\s@#]+)@(\S+)/gm)) {
          used.push(`${folder}/${file}: ${action}`);
          // The pipeline ECF calls in the repository of the project: the installation writes
          // the commit there (README), and ECF refuses a job whose pipeline was not pinned.
          if (action?.startsWith('OWNER/REPOSITORY/') && version === 'COMMIT') continue;
          // A tag or a branch can be moved to other code. A commit cannot.
          if (!/^[0-9a-f]{40}$/.test(version ?? '')) {
            moving.push(`${folder}/${file}: ${action}@${version}`);
          }
        }
      }
    }
    expect(used.length).toBeGreaterThan(5);
    expect(moving).toEqual([]);
  });

  it('install packages only from a lockfile that names each with its checksum, and run no script of a package', () => {
    const installs: string[] = [];
    const used = new Set<string>();
    for (const file of readdirSync(path.join(root, DELIVERED))) {
      for (const job of Object.values(pipeline(file).jobs)) {
        for (const step of job.steps ?? []) {
          for (const line of (step.run ?? '').split('\n')) {
            // Programs that fetch code and run it, or install by a name that can move.
            expect(line, `${file}: ${line}`).not.toMatch(
              /\bnpx\b|\bnpm (install|i|exec|x)\b|curl|wget/,
            );
            if (/\bnpm\b/.test(line)) installs.push(line.trim());
            const tools = /\.github\/ecf\/([a-z]+)-tools\/package-lock\.json/.exec(line);
            if (tools?.[1]) used.add(tools[1]);
          }
        }
      }
    }
    expect(installs.length).toBe(2);
    for (const line of installs) expect(line).toMatch(/^npm ci .*--ignore-scripts\b/);

    const folders = readdirSync(path.join(root, TOOLS));
    expect([...used].sort()).toEqual([...folders].sort());
    for (const folder of folders) {
      const named = JSON.parse(
        readFileSync(path.join(root, TOOLS, folder, 'package.json'), 'utf8'),
      );
      for (const version of Object.values(named.dependencies as Record<string, string>)) {
        expect(version).toMatch(/^\d+\.\d+\.\d+$/);
      }
      const lock = JSON.parse(
        readFileSync(path.join(root, TOOLS, folder, 'package-lock.json'), 'utf8'),
      ) as { packages: Record<string, { integrity?: string; resolved?: string }> };
      const packages = Object.entries(lock.packages).filter(([name]) => name !== '');
      expect(packages.length).toBeGreaterThan(1);
      for (const [name, entry] of packages) {
        expect(entry.integrity, name).toMatch(/^sha512-/);
        expect(entry.resolved, name).toMatch(/^https:\/\/registry\.npmjs\.org\//);
      }
      // Installed, nothing of them is part of ECF: no folder of packages is kept here.
      expect(existsSync(path.join(root, TOOLS, folder, 'node_modules'))).toBe(false);
    }
  });

  it('hand the model key to one step, which only writes it to its file, in a job of the environment of the key', () => {
    const { agent } = pipeline('ecf-agent.yml').jobs;
    expect(agent?.environment).toBe('ecf-agent');
    const holding = (agent?.steps ?? []).filter((step) =>
      JSON.stringify(step.env ?? {}).includes('ANTHROPIC_API_KEY'),
    );
    expect(holding.map((step) => step.run?.trim().split('\n'))).toEqual([
      [
        'umask 077',
        'mkdir -p "$RUNNER_TEMP/ecf/secret"',
        `printf '%s' "$ANTHROPIC_API_KEY" > "$RUNNER_TEMP/ecf/secret/key"`,
      ],
    ]);
    // No step names the key in what it runs, but the one that writes it.
    const naming = (agent?.steps ?? []).filter((step) => (step.run ?? '').includes('API_KEY'));
    expect(naming).toEqual(holding);
    // The step program comes after it, and the key is removed whatever happened.
    const names = (agent?.steps ?? []).map((step) => step.name);
    expect(names.indexOf('Agent')).toBe(names.indexOf(holding[0]?.name) + 1);
    expect(names.indexOf('Remove the model key')).toBe(names.indexOf('Agent') + 1);
    // The caller names the key and the workspace, each by its own name and nothing else: a
    // called pipeline that is named no secret gets an empty one, and "inherit" would hand over
    // every secret of the repository. The caller has no environment and no step, so the value
    // is given to the job of the environment only.
    const caller = pipeline('ecf-agent-dispatch.yml').jobs.agent;
    const named = (name: string) => `\${{ secrets.${name} }}`;
    expect(caller?.secrets).toEqual({
      ANTHROPIC_API_KEY: named('ANTHROPIC_API_KEY'),
      ANTHROPIC_WORKSPACE_ID: named('ANTHROPIC_WORKSPACE_ID'),
    });
    expect(caller?.environment).toBeUndefined();
    expect(caller?.steps).toBeUndefined();
    // Nobody who starts the caller by hand chooses where the key is sent.
    expect(JSON.stringify(pipeline('ecf-agent-dispatch.yml').on)).not.toContain('endpoint');
    const called = pipeline('ecf-agent.yml').on?.workflow_call?.secrets;
    expect(called?.ANTHROPIC_API_KEY).toEqual({ required: true });
    // The job of the unit tests is named none.
    expect(pipeline('ecf-check-dispatch.yml').jobs['unit-tests']?.secrets).toBeUndefined();
  });
});
