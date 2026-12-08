import { randomBytes } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import {
  type AgentTask,
  decodeTask,
  encodeTask,
  MAX_CHANGED_FILES,
  RESULT_SCHEMA,
  readStepRunResult,
  TASK_SCHEMA,
} from '../src/contract.ts';

const task = (change: Record<string, unknown> = {}): AgentTask =>
  ({
    schema: TASK_SCHEMA,
    key: 'run:implementation:1:generate:1',
    model: 'claude-sonnet-5-5',
    role: 'You are an ABAP developer.',
    prompt: 'Implement the requirement. Ünïcödé stays.',
    form: { type: 'object' },
    commands: null,
    limits: { turns: 60, cost: 5, seconds: 1560 },
    ...change,
  }) as AgentTask;

const result = (change: Record<string, unknown> = {}) => ({
  schema: RESULT_SCHEMA,
  key: 'run:implementation:1:generate:1',
  state: 'completed',
  reason: null,
  head: 'a'.repeat(40),
  agent: { product: 'Claude Code', version: '2.1.337', model: 'claude-sonnet-5-5' },
  form: { summary: 'x' },
  changes: [{ path: 'src/a.abap', content: 'x' }],
  binary: [],
  patch: 'diff',
  patchCut: false,
  usage: { turns: 5, cost: 0.05, seconds: 24, inputTokens: 100, outputTokens: 50 },
  denials: 0,
  notes: [],
  ...change,
});

describe('the task ECF hands to a job', () => {
  it('comes back as it was sent', () => {
    expect(decodeTask(encodeTask(task()))).toEqual(task());
    expect(decodeTask(encodeTask(task({ commands: ['ecf-check'] }))).commands).toEqual([
      'ecf-check',
    ]);
  });

  it('is refused when it lacks a part or a limit is none', () => {
    const faults: [Record<string, unknown>, RegExp][] = [
      [{ schema: 'other' }, /not of the form/],
      [{ role: '' }, /lacks "role"/],
      [{ model: 'a model; rm -rf' }, /no model name/],
      [{ form: null }, /form of the answer/],
      [{ commands: ['ok', ''] }, /no list of commands/],
      [{ limits: { turns: 0, cost: 1, seconds: 60 } }, /turn limit/],
      [{ limits: { turns: 5, cost: 0, seconds: 60 } }, /cost limit/],
      [{ limits: { turns: 5, cost: 1, seconds: 1.5 } }, /time limit/],
    ];
    for (const [change, expected] of faults) {
      expect(() => encodeTask(task(change)), JSON.stringify(change)).toThrow(expected);
    }
  });

  it('is refused when it is too large for the input of a pipeline, even packed', () => {
    // Random text does not pack.
    const noise = randomBytes(100_000).toString('base64');
    expect(() => encodeTask(task({ prompt: noise }))).toThrow(/too large to hand to a pipeline/);
  });

  it('is not read from what is no packed task', () => {
    expect(() => decodeTask('not base64 gzip')).toThrow(/cannot be read/);
    const other = gzipSync(Buffer.from(JSON.stringify({ schema: 'x' }))).toString('base64');
    expect(() => decodeTask(other)).toThrow(/not of the form/);
  });
});

describe('the result a job returns', () => {
  it('is read when it has the form', () => {
    expect(readStepRunResult(result())).toEqual({ result: result() });
    expect(
      'result' in
        readStepRunResult(
          result({ state: 'turn-limit', reason: 'limit', changes: [], form: null }),
        ),
    ).toBe(true);
  });

  it('is refused with what is wrong with it', () => {
    const faults: [Record<string, unknown>, RegExp][] = [
      [{ schema: 'x' }, /not of the form/],
      [{ state: 'done' }, /how the run ended/],
      [{ head: 'main' }, /names no commit/],
      [{ agent: { product: 'x' } }, /agent product/],
      [{ changes: [{ path: '', content: 'x' }] }, /names no file/],
      [{ changes: [{ path: 'a', content: 5 }] }, /has no content/],
      [
        {
          changes: [
            { path: 'a', content: 'x' },
            { path: 'a', content: 'y' },
          ],
        },
        /twice/,
      ],
      [
        {
          changes: Array.from({ length: MAX_CHANGED_FILES + 1 }, (_, n) => ({
            path: `f${n}`,
            content: '',
          })),
        },
        /more than 300 files/,
      ],
      [{ changes: [{ path: 'a', content: 'x'.repeat(4 * 1024 * 1024 + 1) }] }, /larger than/],
      [{ binary: [1] }, /no list of paths/],
      [{ patchCut: 'no' }, /patch was cut/],
      [{ usage: { turns: 1 } }, /what the run used/],
      [{ usage: { turns: -1, cost: 0, seconds: 0, inputTokens: 0, outputTokens: 0 } }, /used/],
      [{ notes: [1] }, /notes/],
      [{ state: 'cost-limit', reason: 'limit' }, /returns no change/],
      [{ state: 'failed', reason: null, changes: [] }, /says why/],
    ];
    for (const [change, expected] of faults) {
      const read = readStepRunResult(result(change));
      expect(
        'fault' in read ? read.fault : 'accepted',
        JSON.stringify(change).slice(0, 80),
      ).toMatch(expected);
    }
    expect(readStepRunResult('text')).toEqual({ fault: 'It is not an object.' });
  });
});
