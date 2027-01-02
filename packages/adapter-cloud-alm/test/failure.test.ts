import { ApiError, AuthError, UnexpectedResponseError } from '@consetto/calm-client';
import { describe, expect, it } from 'vitest';
import { refusesKey } from '../src/failure.ts';
import { cloudAlmFailure } from '../src/index.ts';

describe('what a failed request to Cloud ALM means', () => {
  it('tells a sign-in that is refused from an address that does not answer', () => {
    expect(
      cloudAlmFailure(new AuthError('Token request failed with status 401: Bad credentials')),
    ).toEqual({
      text: 'Cloud ALM did not let ECF sign in: Token request failed with status 401: Bad credentials. Check the service key of the API service instance of ECF: client id, client secret, tenant and region.',
      general: true,
    });
    const unreachable = cloudAlmFailure(new AuthError('Token request error: fetch failed'));
    expect(unreachable?.text).toContain('Check the tenant and the region of the connection');
    expect(unreachable?.general).toBe(true);
  });

  it('says of a request that never arrived why, and that the next interval asks again', () => {
    expect(
      cloudAlmFailure(
        new ApiError('HTTP request error: fetch failed', 0, { transport: 'network' }),
      ),
    ).toEqual({
      text: 'Cloud ALM could not be reached: HTTP request error: fetch failed. Check the tenant and the region of the connection, and whether the network lets ECF out.',
      general: true,
    });
    expect(cloudAlmFailure(new ApiError('timed out', 0, { transport: 'timeout' }))).toEqual({
      text: 'Cloud ALM did not answer in time. ECF asks again at the next interval.',
      general: true,
    });
    expect(cloudAlmFailure(new ApiError('Too many', 429, { retryAfterSeconds: 20 }))).toEqual({
      text: 'Cloud ALM takes no more requests for now (429). Cloud ALM asked to wait 20 seconds. ECF asks again at the next interval.',
      general: true,
    });
    expect(cloudAlmFailure(new ApiError('Bad Gateway', 502))?.general).toBe(true);
  });

  it('keeps what the client says to do about a refusal, which is about what was asked for', () => {
    const refused = cloudAlmFailure(
      new ApiError('Forbidden', 403, { hint: 'Add the scope calm-api.tasks.read to ECF.' }),
    );
    expect(refused).toEqual({
      text: 'Cloud ALM refused the request (403): Forbidden. Add the scope calm-api.tasks.read to ECF.',
      general: false,
    });
    expect(cloudAlmFailure(new ApiError('Internal error', 500))).toEqual({
      text: 'Cloud ALM answered with an error of its own (500): Internal error. ECF asks again at the next interval.',
      general: false,
    });
    expect(cloudAlmFailure(new UnexpectedResponseError('Cloud ALM did not return a list'))).toEqual(
      { text: 'Cloud ALM did not return a list.', general: false },
    );
  });

  it('is one line of a length a list shows, and nothing for an error of another kind', () => {
    const long = cloudAlmFailure(new ApiError(`a\n b ${'x'.repeat(900)}`, 400));
    expect(long?.text).toHaveLength(500);
    expect(long?.text.startsWith('Cloud ALM refused the request (400): a b x')).toBe(true);
    expect(cloudAlmFailure(new Error('something else'))).toBeUndefined();
    expect(cloudAlmFailure('a text')).toBeUndefined();
  });
});

describe('whether Cloud ALM takes the key of ECF (RUN-16)', () => {
  it('is no when it refuses the sign-in, and is not told by anything else', () => {
    const refusals = [
      new AuthError('Token request failed with status 401: Bad credentials'),
      new ApiError('Unauthorized', 401),
    ];
    const others = [
      new AuthError('Token request error: fetch failed'),
      new AuthError('Token request failed with status 503: Busy'),
      new ApiError('Forbidden', 403),
      new ApiError('Bad Gateway', 502),
      new Error('401'),
    ];
    expect(refusals.map(refusesKey)).toEqual([true, true]);
    expect(others.map(refusesKey)).toEqual([false, false, false, false, false]);
  });
});
