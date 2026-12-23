import { describe, expect, it } from 'vitest';
import {
  isDevelopmentSignIn,
  refusedUnderDevelopmentSignIn,
  signOutAddress,
  unsafeSignIn,
} from '../../srv/start-up-checks.ts';

describe('where a person signs out', () => {
  it('is the router that keeps the session, and nowhere on a developer machine', () => {
    expect(signOutAddress('xsuaa')).toBe('/sign-out');
    // No router and no session: nothing is offered.
    for (const kind of ['mocked', 'basic', 'dummy', undefined]) {
      expect(signOutAddress(kind), String(kind)).toBeNull();
    }
  });
});

describe('start-up check of the sign-in', () => {
  it('allows the development sign-in on a developer machine', () => {
    expect(unsafeSignIn('mocked', {})).toBeUndefined();
  });

  it('allows an identity service everywhere', () => {
    expect(unsafeSignIn('xsuaa', { VCAP_APPLICATION: '{}' })).toBeUndefined();
    expect(unsafeSignIn('ias', { KUBERNETES_SERVICE_HOST: '10.0.0.1' })).toBeUndefined();
  });

  it('refuses the development sign-in on a platform', () => {
    expect(unsafeSignIn('mocked', { VCAP_APPLICATION: '{}' })).toMatch(/Cloud Foundry/);
    expect(unsafeSignIn('basic', { KUBERNETES_SERVICE_HOST: '10.0.0.1' })).toMatch(/Kubernetes/);
    expect(unsafeSignIn('dummy', { VCAP_APPLICATION: '{}' })).toMatch(/development only/);
    expect(unsafeSignIn(undefined, { VCAP_APPLICATION: '{}' })).toMatch(/not configured/);
  });
});

describe('the development sign-in outside a platform', () => {
  it('is the one that takes its users from the configuration file', () => {
    expect(isDevelopmentSignIn('mocked')).toBe(true);
    expect(isDevelopmentSignIn(undefined)).toBe(true);
    expect(isDevelopmentSignIn('xsuaa')).toBe(false);
  });

  it('answers requests from the machine the backend runs on', () => {
    for (const address of ['127.0.0.1', '::1', '::ffff:127.0.0.1', '127.8.0.3']) {
      expect(refusedUnderDevelopmentSignIn(address, {}, {}), address).toBeUndefined();
    }
  });

  it('refuses a request from another machine, and one a proxy passed on', () => {
    // A virtual machine or a container started without the production profile.
    for (const address of [
      '10.0.0.7',
      '172.17.0.1',
      '::ffff:192.168.1.20',
      '2001:db8::1',
      undefined,
    ]) {
      expect(refusedUnderDevelopmentSignIn(address, {}, {}), String(address)).toMatch(
        /only requests from the machine it runs on/,
      );
    }
    // A reverse proxy on the same machine makes every request look local.
    for (const header of ['x-forwarded-for', 'forwarded', 'x-real-ip', 'x-forwarded-host']) {
      expect(refusedUnderDevelopmentSignIn('127.0.0.1', { [header]: '203.0.113.9' }, {})).toMatch(
        /NODE_ENV=production/,
      );
    }
  });

  it('is opened for the network only by who says so', () => {
    const open = { ECF_DEVELOPMENT_SIGN_IN: 'network' };
    expect(refusedUnderDevelopmentSignIn('10.0.0.7', {}, open)).toBeUndefined();
    expect(
      refusedUnderDevelopmentSignIn('10.0.0.7', {}, { ECF_DEVELOPMENT_SIGN_IN: 'yes' }),
    ).toBeDefined();
  });
});
