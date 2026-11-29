import { describe, expect, it } from 'vitest';
import { configuredConnection } from '../../srv/cloud-alm/connection.ts';

describe('configured connection to Cloud ALM', () => {
  const complete = {
    CALM_TENANT: 'acme',
    CALM_REGION: 'eu10',
    CALM_CLIENT_ID: 'id',
    CALM_CLIENT_SECRET: 'secret',
  };

  it('is read from the environment', () => {
    expect(configuredConnection(complete)).toEqual({
      tenant: 'acme',
      region: 'eu10',
      clientId: 'id',
      clientSecret: 'secret',
    });
    expect(configuredConnection({ ...complete, CALM_AUTH_REGION: 'eu10' })).toMatchObject({
      authRegion: 'eu10',
    });
  });

  it('is absent unless every part is there, so that the backend starts without Cloud ALM', () => {
    expect(configuredConnection({})).toBeUndefined();
    for (const missing of Object.keys(complete)) {
      expect(configuredConnection({ ...complete, [missing]: '' }), missing).toBeUndefined();
    }
  });
});
