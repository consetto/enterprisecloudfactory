import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { fakeGitHub, ROOT } from './fake-github.ts';
import { zipOf } from './zip-of.ts';

const PINNED = 'fd1bfb6b55a1a3ac258dc4d8a7e6541a400d3c5f';

/** A workflow run as GitHub returns it, with what ECF reads of it. */
const run = (change: Record<string, unknown> = {}) => ({
  id: 4711,
  status: 'completed',
  conclusion: 'success',
  event: 'workflow_dispatch',
  path: '.github/workflows/ecf-agent-dispatch.yml',
  head_branch: 'main',
  head_sha: 'a'.repeat(40),
  html_url: 'https://github.com/consetto/test-repo/actions/runs/4711',
  triggering_actor: { id: 99, login: 'ecf-consetto-dev[bot]', type: 'Bot' },
  referenced_workflows: [
    { path: `consetto/test-repo/.github/workflows/ecf-agent.yml@${PINNED}`, sha: PINNED },
  ],
  ...change,
});

describe('starting a pipeline at GitHub', () => {
  it('starts the workflow on a branch with inputs, and returns the run GitHub names', async () => {
    const { repository, calls } = fakeGitHub({
      [`POST ${ROOT}/actions/workflows/ecf-agent-dispatch.yml/dispatches`]: () => ({
        json: { workflow_run_id: 4711, html_url: 'https://github.com/x/actions/runs/4711' },
      }),
    });
    expect(
      await repository.startPipeline({
        pipeline: 'ecf-agent-dispatch.yml',
        branch: 'main',
        inputs: { task: 'packed', key: 'r:s:1:g:1' },
      }),
    ).toEqual({ ok: true, id: '4711', url: 'https://github.com/x/actions/runs/4711' });
    const sent = calls.at(-1);
    expect(sent?.body).toEqual({
      ref: 'main',
      inputs: { task: 'packed', key: 'r:s:1:g:1' },
      return_run_details: true,
    });
    expect(sent?.token).toContain('actions');
  });

  it('asks GitHub to end a run, and says when there was nothing to end', async () => {
    const { repository, calls } = fakeGitHub({
      [`POST ${ROOT}/actions/runs/4711/cancel`]: () => ({ status: 202, json: {} }),
      // A run that has ended, and one the repository does not have.
      [`POST ${ROOT}/actions/runs/4712/cancel`]: () => ({
        status: 409,
        json: { message: 'Cannot cancel a workflow run that is completed.' },
      }),
      [`POST ${ROOT}/actions/runs/4713/cancel`]: () => ({
        status: 404,
        json: { message: 'Not Found' },
      }),
      [`POST ${ROOT}/actions/runs/4714/cancel`]: () => ({
        status: 403,
        json: { message: 'Resource not accessible by integration' },
      }),
    });
    expect(await repository.cancelPipelineRun('4711')).toBe(true);
    expect(calls.at(-1)?.token).toContain('actions');
    expect(await repository.cancelPipelineRun('4712')).toBe(false);
    expect(await repository.cancelPipelineRun('4713')).toBe(false);
    // What is no number of a run is not sent anywhere.
    const before = calls.length;
    expect(await repository.cancelPipelineRun('../4711')).toBe(false);
    expect(calls).toHaveLength(before);
    // A refusal for another reason is an error: the App may lack the permission.
    await expect(repository.cancelPipelineRun('4714')).rejects.toThrow(/403/);
  });

  it('passes on a refusal, and does not guess a run GitHub did not name', async () => {
    const refusing = fakeGitHub({
      [`POST ${ROOT}/actions/workflows/none.yml/dispatches`]: () => ({
        status: 404,
        json: { message: 'Not Found' },
      }),
      [`POST ${ROOT}/actions/workflows/silent.yml/dispatches`]: () => ({ status: 204, text: '' }),
    });
    expect(
      await refusing.repository.startPipeline({ pipeline: 'none.yml', branch: 'main', inputs: {} }),
    ).toEqual({ ok: false, message: 'GitHub answered 404: Not Found' });
    expect(
      await refusing.repository.startPipeline({
        pipeline: 'silent.yml',
        branch: 'main',
        inputs: {},
      }),
    ).toEqual({ ok: false, message: 'GitHub started the workflow and did not say which run.' });
  });
});

describe('reading a run of a pipeline at GitHub', () => {
  it('says how it ended, what started it, and which workflow it called at which commit', async () => {
    const { repository } = fakeGitHub({
      [`GET ${ROOT}/actions/runs/4711`]: () => ({ json: run() }),
    });
    expect(await repository.pipelineRun('4711')).toEqual({
      id: '4711',
      state: 'ended',
      conclusion: 'succeeded',
      event: 'workflow_dispatch',
      pipeline: '.github/workflows/ecf-agent-dispatch.yml',
      branch: 'main',
      commit: 'a'.repeat(40),
      called: [
        {
          pipeline: 'consetto/test-repo/.github/workflows/ecf-agent.yml',
          commit: PINNED,
          pinned: true,
        },
      ],
      startedBy: { id: '99', login: 'ecf-consetto-dev[bot]', kind: 'program' },
      url: 'https://github.com/consetto/test-repo/actions/runs/4711',
    });
  });

  it('tells a workflow called by a branch from one pinned by commit', async () => {
    const { repository } = fakeGitHub({
      [`GET ${ROOT}/actions/runs/4711`]: () => ({
        json: run({
          referenced_workflows: [
            {
              path: 'consetto/test-repo/.github/workflows/ecf-agent.yml@refs/heads/main',
              sha: PINNED,
              ref: 'refs/heads/main',
            },
          ],
        }),
      }),
    });
    expect((await repository.pipelineRun('4711'))?.called[0]?.pinned).toBe(false);
  });

  it('reads a run that waits or runs, one that failed, and none', async () => {
    const states: Record<string, unknown>[] = [
      { status: 'queued', conclusion: null },
      { status: 'in_progress', conclusion: null },
      { status: 'completed', conclusion: 'failure' },
      { status: 'completed', conclusion: 'timed_out' },
      { status: 'completed', conclusion: 'action_required' },
    ];
    const { repository } = fakeGitHub({
      [`GET ${ROOT}/actions/runs/1`]: () => ({ json: run(states.shift()) }),
      [`GET ${ROOT}/actions/runs/2`]: () => ({ status: 404, json: { message: 'Not Found' } }),
    });
    const read = async () => {
      const found = await repository.pipelineRun('1');
      return [found?.state, found?.conclusion];
    };
    expect(await read()).toEqual(['waiting', null]);
    expect(await read()).toEqual(['running', null]);
    expect(await read()).toEqual(['ended', 'failed']);
    expect(await read()).toEqual(['ended', 'timed-out']);
    expect(await read()).toEqual(['ended', 'other']);
    expect(await repository.pipelineRun('2')).toBeNull();
    expect(await repository.pipelineRun('../../x')).toBeNull();
  });
});

describe('fetching what a run stored', () => {
  const archive = zipOf([{ name: 'result.json', content: '{"ok":true}' }]);
  const digest = `sha256:${createHash('sha256').update(archive).digest('hex')}`;
  const routes = (stored: Record<string, unknown>[], bytes = archive) => ({
    [`GET ${ROOT}/actions/runs/4711/artifacts`]: () => ({ json: { artifacts: stored } }),
    [`GET ${ROOT}/actions/artifacts/8/zip`]: () => ({ bytes }),
  });

  it('returns the files, after comparing what it fetched with the digest GitHub keeps', async () => {
    const { repository, calls } = fakeGitHub(
      routes([{ id: 8, name: 'ecf-result', size_in_bytes: archive.length, digest }]),
    );
    const files = await repository.pipelineFiles('4711', 'ecf-result', 1000);
    expect(new TextDecoder().decode(files?.get('result.json'))).toBe('{"ok":true}');
    expect(calls.find((call) => call.path.endsWith('/artifacts'))?.query.name).toBe('ecf-result');
  });

  it('returns nothing when the run stored nothing under the name, or it expired', async () => {
    expect(
      await fakeGitHub(routes([])).repository.pipelineFiles('4711', 'ecf-result', 1000),
    ).toBeNull();
    const expired = fakeGitHub(
      routes([{ id: 8, name: 'ecf-result', size_in_bytes: 10, digest, expired: true }]),
    );
    expect(await expired.repository.pipelineFiles('4711', 'ecf-result', 1000)).toBeNull();
  });

  it('refuses what does not match its digest, has none, or is larger than the limit', async () => {
    const other = zipOf([{ name: 'result.json', content: '{"ok":false}' }]);
    const stored = [{ id: 8, name: 'ecf-result', size_in_bytes: archive.length, digest }];
    await expect(
      fakeGitHub(routes(stored, other)).repository.pipelineFiles('4711', 'ecf-result', 1000),
    ).rejects.toThrow(/does not match the digest/);
    await expect(
      fakeGitHub(
        routes([{ id: 8, name: 'ecf-result', size_in_bytes: archive.length }]),
      ).repository.pipelineFiles('4711', 'ecf-result', 1000),
    ).rejects.toThrow(/keeps no digest/);
    await expect(
      fakeGitHub(routes(stored)).repository.pipelineFiles('4711', 'ecf-result', 5),
    ).rejects.toThrow(/more than 5 bytes/);
  });
});
