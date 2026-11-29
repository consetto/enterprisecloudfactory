import { describe, expect, it } from 'vitest';
import { unsafeSignIn } from '../../srv/start-up-checks.ts';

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
