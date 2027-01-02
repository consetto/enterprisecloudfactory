/**
 * The start of the backend (architecture, section 7.1): what a scheduled task may need is in
 * place before the first task is asked for. A task that is due is carried out at once, and
 * after the death of an instance the sweep is due: it then takes a step that waits.
 */
import cds from '@sap/cds';
import { afterAll, describe, expect, it } from 'vitest';
import {
  gitProvider,
  setGitProvider,
  setStepExecutor,
  setTemplateSource,
  setWorkItemPort,
  stepExecutor,
  stepExecutors,
  templateSource,
} from '../../srv/ports.ts';
import { install, schedule } from '../../srv/start-up.ts';
import type { ScheduledTask } from '../../srv/tasks.ts';
import { FakeWorkItems } from './fake-work-items.ts';
import { MemoryGit } from './memory-git.ts';
import { backend } from './support.ts';

backend();

const env = cds.env as unknown as { ecf: Record<string, unknown> };
const before = { ...env.ecf };
afterAll(() => {
  env.ecf = before;
});

/** The start as the backend makes it, with a look at what is there when a task is asked for. */
async function start(): Promise<{ task: string; executors: string[]; templates: boolean }[]> {
  const asked: { task: string; executors: string[]; templates: boolean }[] = [];
  install();
  await schedule(async (task: ScheduledTask) => {
    asked.push({
      task: task.name,
      executors: [...stepExecutors().keys()].sort(),
      templates: templateSource() !== undefined,
    });
  });
  return asked;
}

describe('the start of the backend', () => {
  it('has everything in place that carries out a step before it asks for the first task', async () => {
    // As a new instance finds it: nothing is there yet.
    for (const kind of [...stepExecutors().keys()]) setStepExecutor(kind, undefined);
    setTemplateSource(undefined);
    setGitProvider(new MemoryGit({}));
    env.ecf = {
      ...before,
      audit: { verifyEvery: '24h' },
      runs: { sweepEvery: '30s' },
      git: { readEvery: '1min', readJobsEvery: '20s' },
    };

    const asked = await start();

    expect(asked.map((each) => each.task)).toEqual([
      'ecf-audit-verification',
      'ecf-run-sweep',
      'ecf-key-check',
      'ecf-pull-request-reading',
      'ecf-runner-job-reading',
    ]);
    // The steps of the delivered templates that need no key: checks, the feature in Cloud ALM,
    // and the agents that generate in a job of the pipeline.
    for (const each of asked) {
      expect(each.executors, each.task).toEqual(
        expect.arrayContaining(['agent:runner', 'check', 'cloud-alm']),
      );
      expect(each.templates, each.task).toBe(true);
    }
  });

  it('asks for no task that reads pull requests without a git provider', async () => {
    setGitProvider(undefined);
    setStepExecutor('agent:runner', undefined);
    env.ecf = { ...before, runs: { sweepEvery: '30s' }, git: { readEvery: '1min' } };

    const asked = await start();

    expect(asked.map((each) => each.task)).toEqual(['ecf-run-sweep', 'ecf-key-check']);
    expect(gitProvider()).toBeUndefined();
    expect(stepExecutor('agent:runner')).toBeUndefined();
  });

  it('asks for no task that is switched off', async () => {
    env.ecf = {
      ...before,
      audit: { verifyEvery: false },
      runs: { sweepEvery: false },
      keys: { checkEvery: false },
      git: { readEvery: false, readJobsEvery: false },
    };
    setGitProvider(new MemoryGit({}));

    expect(await start()).toEqual([]);
  });

  it('asks for the marking of checked features where ECF may write to Cloud ALM and knows its address', async () => {
    setGitProvider(undefined);
    const quiet = {
      ...before,
      audit: { verifyEvery: false },
      runs: { sweepEvery: false },
      keys: { checkEvery: false },
      cloudAlm: { readEvery: false, readTeamsEvery: false, compareEvery: false },
    };
    const port = new FakeWorkItems();
    setWorkItemPort(port);
    try {
      env.ecf = { ...quiet, publicUrl: 'https://ecf.example.com' };
      expect((await start()).map((each) => each.task)).toEqual(['ecf-feature-marking']);
      // Without its address there is nothing to link to, and an installation that only reads
      // writes no mark.
      env.ecf = quiet;
      expect(await start()).toEqual([]);
      port.writer = undefined;
      env.ecf = { ...quiet, publicUrl: 'https://ecf.example.com' };
      expect(await start()).toEqual([]);
    } finally {
      setWorkItemPort(undefined);
    }
  });

  it('starts without a connection whose configuration cannot be used, and with everything else', async () => {
    for (const kind of [...stepExecutors().keys()]) setStepExecutor(kind, undefined);
    setTemplateSource(undefined);
    setGitProvider(undefined);
    const requires = (cds.env as unknown as { requires: Record<string, unknown> }).requires;
    const kept = { claude: requires.claude, github: requires.github };
    // A workspace that no id names, and a key file that is not there: both are refused where
    // the connection is built.
    requires.claude = { credentials: { apiKey: 'a-key', workspaceId: 'no id has this form' } };
    requires.github = { credentials: { appId: '1', keyFile: '/nowhere/key-of-the-app' } };
    env.ecf = { ...before, runs: { sweepEvery: '30s' } };
    try {
      const asked = await start();
      expect(stepExecutor('agent:backend')).toBeUndefined();
      expect(gitProvider()).toBeUndefined();
      // What needs neither is there, and the work of the backend is asked for.
      expect([...stepExecutors().keys()].sort()).toEqual(['check', 'cloud-alm']);
      expect(templateSource()).toBeDefined();
      expect(asked.map((each) => each.task)).toEqual(['ecf-run-sweep', 'ecf-key-check']);
    } finally {
      requires.claude = kept.claude;
      requires.github = kept.github;
    }
  });
});
