import { describe, expect, it } from 'vitest';
import { judgeEnding, readTranscript, usageOf } from '../src/outcome.ts';

const limits = { turns: 60, cost: 5, seconds: 1560 };
const lines = (...messages: Record<string, unknown>[]) =>
  messages.map((message) => JSON.stringify(message)).join('\n');
const init = { type: 'system', subtype: 'init', sandbox_enabled: true };
const result = (change: Record<string, unknown> = {}) => ({
  type: 'result',
  subtype: 'success',
  is_error: false,
  num_turns: 6,
  total_cost_usd: 0.0384,
  terminal_reason: 'completed',
  structured_output: { summary: 'x' },
  modelUsage: {
    'claude-sonnet-5-5': {
      inputTokens: 10,
      cacheReadInputTokens: 17_011,
      cacheCreationInputTokens: 3851,
      outputTokens: 2710,
    },
  },
  ...change,
});
const judge = (
  output: string,
  more: { exitCode?: number | null; timedOut?: boolean; errors?: string } = {},
) =>
  judgeEnding({
    transcript: readTranscript(output),
    exitCode: more.exitCode === undefined ? 0 : more.exitCode,
    timedOut: more.timedOut ?? false,
    errors: more.errors ?? '',
    limits,
  });

describe('how a run of the agent product ended', () => {
  it('completed: a result without an error, with the answer in the form', () => {
    expect(judge(lines(init, result()))).toEqual({ state: 'completed', reason: null });
  });

  it('names the limit a run reached', () => {
    expect(
      judge(lines(init, result({ subtype: 'error_max_turns', is_error: true })), { exitCode: 1 }),
    ).toEqual({
      state: 'turn-limit',
      reason: 'The agent reached its limit of 60 turns (6 turns, 0.04 US dollars).',
    });
    expect(
      judge(lines(init, result({ subtype: 'error_max_budget_usd', is_error: true })), {
        exitCode: 1,
      }).state,
    ).toBe('cost-limit');
    expect(judge(lines(init), { exitCode: 143, timedOut: true })).toEqual({
      state: 'time-limit',
      reason: 'The agent did not finish within its time limit of 1560 seconds.',
    });
  });

  it('does not take the name of the result for success: an error of the model endpoint', () => {
    const ended = judge(
      lines(
        init,
        result({
          is_error: true,
          terminal_reason: 'api_error',
          result: 'API Error: 400 This API key is not scoped to a workspace',
          structured_output: undefined,
        }),
      ),
      { exitCode: 1 },
    );
    expect(ended.state).toBe('model-error');
    expect(ended.reason).toContain('not scoped to a workspace');
  });

  it('tells a sandbox that could not start from one that was on and did not work', () => {
    expect(
      judge('', {
        exitCode: 1,
        errors: 'Error: sandbox required but unavailable: socat not installed',
      }).state,
    ).toBe('no-sandbox');
    expect(judge(lines({ ...init, sandbox_enabled: false }, result())).state).toBe('no-sandbox');
    const broken = lines(
      init,
      {
        type: 'user',
        message: {
          content: [
            {
              type: 'tool_result',
              content:
                'Exit code 1\napply-seccomp: write /proc/self/setgroups (nested userns is capability-restricted): Permission denied',
            },
          ],
        },
      },
      result(),
    );
    expect(judge(broken).state).toBe('sandbox-broken');
  });

  it('does not take the words of a file the agent read for a broken sandbox', () => {
    const quoted = lines(
      init,
      {
        type: 'user',
        message: {
          content: [
            { type: 'tool_result', content: [{ text: 'notes.txt: apply-seccomp: is a tool' }] },
          ],
        },
      },
      result(),
    );
    expect(judge(quoted).state).toBe('completed');
  });

  it('is an invalid result without the answer in the form', () => {
    expect(judge(lines(init, result({ structured_output: undefined }))).state).toBe(
      'invalid-result',
    );
    expect(
      judge(
        lines(init, result({ subtype: 'error_max_structured_output_retries', is_error: true })),
        { exitCode: 1 },
      ).state,
    ).toBe('invalid-result');
  });

  it('failed: no result at all, another error, or an exit code that says so', () => {
    expect(judge(lines(init), { exitCode: 137 })).toEqual({
      state: 'failed',
      reason: 'The agent product ended without a result (exit code 137).',
    });
    expect(
      judge(lines(init, result({ subtype: 'error_during_execution', is_error: true })), {
        exitCode: 1,
      }).state,
    ).toBe('failed');
    expect(judge(lines(init, result()), { exitCode: 2 }).state).toBe('failed');
  });

  it('passes over lines that are no messages, and counts what the run used', () => {
    const transcript = readTranscript(`not json\n\n${lines(init, result())}\n{"cut":`);
    expect(usageOf(transcript, 22)).toEqual({
      turns: 6,
      cost: 0.0384,
      seconds: 22,
      inputTokens: 20_872,
      outputTokens: 2710,
    });
    expect(usageOf(readTranscript(''), 3)).toEqual({
      turns: 0,
      cost: 0,
      seconds: 3,
      inputTokens: 0,
      outputTokens: 0,
    });
  });
});
