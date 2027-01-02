import cds from '@sap/cds';
import { afterEach, describe, expect, it } from 'vitest';
import { useRefused } from '../../srv/agents/allowed.ts';

const env = cds.env as unknown as { ecf?: Record<string, unknown> };
const before = env.ecf;
afterEach(() => {
  env.ecf = before;
});
const allow = (lists: unknown) => {
  env.ecf = { ...before, agents: { allow: lists } };
};

const use = {
  product: 'Claude',
  models: ['claude-opus-5-5', 'claude-opus-4-8'],
  endpoint: 'https://api.anthropic.com',
};
const gateway = { ...use, endpoint: 'https://gateway.example.com/claude' };

describe('what agents may use (AI-10, NFR-06)', () => {
  it('is everything at the address of the Claude API, when nothing is said', () => {
    allow(undefined);
    expect(useRefused(use, 'p1')).toBeUndefined();
    expect(useRefused(gateway, 'p1')).toContain(
      'This installation does not allow the address https://gateway.example.com/claude.',
    );
  });

  it('is what the lists of the installation name, with the models a request is passed on to', () => {
    allow({ models: ['claude-opus-5-5'] });
    expect(useRefused(use)).toContain('the model "claude-opus-4-8"');
    expect(useRefused({ ...use, models: ['claude-opus-5-5'] })).toBeUndefined();
    allow({ products: ['Claude Code'] });
    expect(useRefused(use)).toContain('the agent product "Claude"');
    allow({ endpoints: ['https://gateway.example.com/claude/'] });
    expect(useRefused(gateway)).toBeUndefined();
    expect(useRefused(use)).toContain('the address https://api.anthropic.com');
  });

  it('is narrower for a project, never wider', () => {
    allow({
      models: use.models,
      projects: {
        strict: { models: ['claude-sonnet-5-5'] },
        wide: { endpoints: [gateway.endpoint] },
      },
    });
    expect(useRefused(use, 'other')).toBeUndefined();
    expect(useRefused(use, 'strict')).toContain('This project does not allow the model');
    expect(useRefused(gateway, 'wide')).toContain('This installation does not allow');
  });

  it('is nothing where a list is no list', () => {
    allow({ models: 'claude-opus-5-5' });
    expect(useRefused(use)).toContain('does not allow the model');
  });
});
