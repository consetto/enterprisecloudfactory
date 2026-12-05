import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { fakeGitHub } from './fake-github.ts';

const SECRET = 'secret-for-tests';
const signed = (payload: unknown, event: string, secret = SECRET) => {
  const body = new TextEncoder().encode(JSON.stringify(payload));
  return {
    body,
    headers: {
      'x-hub-signature-256': `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`,
      'x-github-event': event,
      'x-github-delivery': '72d3162e-cc78-11e3-81ab-4c9367dc0958',
    },
  };
};
const pull = (action: string, merged = false) => ({
  action,
  pull_request: { number: 12, merged },
  repository: { full_name: 'consetto/test-repo' },
});

describe('a delivery of GitHub', () => {
  const { github } = fakeGitHub({}, { webhookSecret: SECRET });
  const read = (payload: unknown, event: string) => {
    const { headers, body } = signed(payload, event);
    return github.delivery(headers, body);
  };

  it('is accepted with the signature over its bytes, and says which pull request to look at', () => {
    expect(read(pull('opened'), 'pull_request')).toEqual({
      accepted: true,
      id: '72d3162e-cc78-11e3-81ab-4c9367dc0958',
      event: { type: 'pull-request', repository: 'consetto/test-repo', number: 12, what: 'opened' },
    });
    const what = (payload: unknown, event: string) => {
      const delivery = read(payload, event);
      return delivery.accepted && delivery.event.type === 'pull-request'
        ? delivery.event.what
        : delivery.accepted && delivery.event.type;
    };
    expect(what(pull('synchronize'), 'pull_request')).toBe('updated');
    expect(what(pull('closed'), 'pull_request')).toBe('closed');
    expect(what(pull('closed', true), 'pull_request')).toBe('merged');
    expect(what(pull('submitted'), 'pull_request_review')).toBe('reviewed');
    expect(what(pull('dismissed'), 'pull_request_review')).toBe('reviewed');
    // Accepted, and nothing ECF acts on.
    expect(what(pull('labeled'), 'pull_request')).toBe('other');
    expect(what({ zen: 'Keep it logically awesome.' }, 'ping')).toBe('other');
  });

  it('is refused without the signature, with another secret, or when one byte differs', () => {
    const { headers, body } = signed(pull('opened'), 'pull_request');
    const refusal = {
      accepted: false,
      reason: 'The delivery does not carry the signature of GitHub.',
    };
    expect(github.delivery({ ...headers, 'x-hub-signature-256': undefined }, body)).toEqual(
      refusal,
    );
    expect(
      github.delivery(signed(pull('opened'), 'pull_request', 'another').headers, body),
    ).toEqual(refusal);
    const changed = body.slice();
    changed[changed.length - 2] = 0x20;
    expect(github.delivery(headers, changed)).toEqual(refusal);
    // The old signature with SHA-1 is not looked at.
    expect(
      github.delivery(
        {
          ...headers,
          'x-hub-signature-256': undefined,
          'x-hub-signature': `sha1=${createHmac('sha1', SECRET).update(body).digest('hex')}`,
        },
        body,
      ),
    ).toEqual(refusal);
  });

  it('is refused when it does not say what it is or cannot be read', () => {
    const { headers, body } = signed(pull('opened'), 'pull_request');
    expect(github.delivery({ ...headers, 'x-github-delivery': undefined }, body)).toEqual({
      accepted: false,
      reason: 'The delivery does not say what it is.',
    });
    const broken = new TextEncoder().encode('{"action":');
    expect(
      github.delivery(
        {
          ...headers,
          'x-hub-signature-256': `sha256=${createHmac('sha256', SECRET).update(broken).digest('hex')}`,
        },
        broken,
      ),
    ).toEqual({ accepted: false, reason: 'The delivery cannot be read.' });
  });

  it('is always refused when no secret is configured', () => {
    const without = fakeGitHub({}).github;
    const { headers, body } = signed(pull('opened'), 'pull_request', '');
    expect(without.delivery(headers, body)).toEqual({
      accepted: false,
      reason: 'No secret for deliveries is configured.',
    });
  });
});
