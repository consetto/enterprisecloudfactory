import { MockAgent } from 'undici';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  ApiError,
  type CloudAlmConnection,
  ConfigError,
  createCloudAlmClients,
  DEFAULT_REQUEST_SHARE,
} from '../src/index.ts';

const API = 'https://acme.eu10.alm.cloud.sap';
const TOKEN_HOST = 'https://acme.authentication.eu10.hana.ondemand.com';

const connection: CloudAlmConnection = {
  tenant: 'acme',
  region: 'eu10',
  clientId: 'id',
  clientSecret: 'secret',
};

describe('connection to Cloud ALM', () => {
  let agent: MockAgent;

  beforeEach(() => {
    // Only what a test announces is answered; any other request fails.
    agent = new MockAgent();
    agent.disableNetConnect();
    agent
      .get(TOKEN_HOST)
      .intercept({ path: '/oauth/token', method: 'POST' })
      .reply(200, { access_token: 'tok', expires_in: 3600 })
      .persist();
  });

  afterEach(async () => {
    await agent.close();
  });

  it('reads with a token of the API service instance', async () => {
    agent
      .get(API)
      .intercept({
        path: '/api/calm-features/v1/Features?$top=1',
        headers: { authorization: 'Bearer tok' },
      })
      .reply(200, { value: [{ uuid: 'f1' }] });
    const clients = createCloudAlmClients(connection, { dispatcher: agent });
    const page = await clients.listOData('features', 'Features', { top: 1 });
    expect(page.value).toEqual([{ uuid: 'f1' }]);
  });

  it('reads only, unless creating or changing is switched on', async () => {
    const readOnly = createCloudAlmClients(connection, { dispatcher: agent });
    // No request is announced: one that left would fail as a network error, not as this refusal.
    await expect(readOnly.create('tasks', 'tasks', { title: 'x' })).rejects.toBeInstanceOf(
      ConfigError,
    );
    await expect(readOnly.updateOData('features', 'Features', 'k', {})).rejects.toBeInstanceOf(
      ConfigError,
    );

    agent
      .get(API)
      .intercept({ path: '/api/calm-tasks/v1/tasks', method: 'POST' })
      .reply(201, { id: 't1' });
    const creating = createCloudAlmClients(connection, { dispatcher: agent, create: true });
    await expect(creating.create('tasks', 'tasks', { title: 'x' })).resolves.toEqual({ id: 't1' });
    // Creating does not include changing.
    await expect(creating.updateOData('features', 'Features', 'k', {})).rejects.toBeInstanceOf(
      ConfigError,
    );
  });

  it('names ECF and the missing scope when Cloud ALM refuses', async () => {
    agent.get(API).intercept({ path: '/api/calm-tasks/v1/tasks' }).reply(403, 'Forbidden');
    const clients = createCloudAlmClients(connection, { dispatcher: agent });
    const refusal = await clients.getRest('tasks', '/tasks').catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(ApiError);
    expect((refusal as ApiError).status).toBe(403);
    expect((refusal as ApiError).hint).toContain(
      'behind ECF probably lacks the scope calm-api.tasks.read',
    );
  });

  it('stays within its share of the request limit', async () => {
    const share = { requests: 2, windowMs: 200 };
    agent.get(API).intercept({ path: '/api/calm-projects/v1/projects' }).reply(200, []).times(5);
    const clients = createCloudAlmClients(connection, { dispatcher: agent, share });
    const start = Date.now();
    const finished: number[] = [];
    await Promise.all(
      Array.from({ length: 5 }, async () => {
        await clients.getRest('projects', '/projects');
        finished.push(Date.now() - start);
      }),
    );
    finished.sort((a, b) => a - b);
    // Two at once, two a window later, the last one two windows later. That the first two are
    // not held back is said by their distance, which a slow machine does not stretch as it
    // stretches the time since the start.
    expect((finished[1] as number) - (finished[0] as number)).toBeLessThan(share.windowMs / 2);
    expect(finished[2]).toBeGreaterThanOrEqual(share.windowMs - 5);
    expect(finished[4]).toBeGreaterThanOrEqual(2 * share.windowMs - 5);
  });

  it('takes a fifth of the limit of a tenant by default', () => {
    expect(DEFAULT_REQUEST_SHARE).toEqual({ requests: 100, windowMs: 5000 });
  });

  it('refuses a connection that names something other than a tenant and a region', () => {
    // Both become host names the client secret is sent to.
    for (const broken of [
      { ...connection, tenant: 'evil.example.com/x' },
      { ...connection, region: 'example.com' },
      { ...connection, authRegion: 'evil.example.com/x' },
      { ...connection, clientSecret: '' },
    ]) {
      expect(() => createCloudAlmClients(broken, { dispatcher: agent })).toThrow(ConfigError);
    }
  });
});
