/**
 * Attacks on the HTTP surface of the backend that no other test file tries (architecture,
 * sections 8.1 and 8.7). Each must fail. The list of all attacks, with the test that proves each,
 * is `test/security/attacks.ts`.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import cds from '@sap/cds';
import { afterAll, describe, expect, it } from 'vitest';
import { UI_POLICY } from '../../srv/ui/static.ts';
import { as, backend } from './support.ts';

// A built UI of one page, so that the test does not depend on the build of the real one.
const ui = mkdtempSync(join(tmpdir(), 'ecf-ui-'));
writeFileSync(join(ui, 'index.html'), '<!doctype html><title>ECF</title>');
writeFileSync(join(ui, 'app.js'), 'void 0;');
// Beside the folder of the UI, where no request may reach.
writeFileSync(`${ui}.secret`, 'not for anyone');
afterAll(() => {
  rmSync(ui, { recursive: true, force: true });
  rmSync(`${ui}.secret`, { force: true });
});

const { test, sql } = backend();
(cds.env as unknown as { ecf: { ui?: { folder: string } } }).ecf.ui = { folder: ui };
const { GET, POST, PATCH, PUT, DELETE } = test;

const ROLES = ['viewer', 'developer', 'reviewer', 'process-admin', 'system-admin', 'auditor'];
const ANY = { validateStatus: () => true, maxRedirects: 0 };

interface Service {
  name: string;
  path: string;
  entities: string[];
}

/** The services the backend serves over HTTP, with the entities each shows. */
const served = (): Service[] =>
  [...(cds.model?.services ?? [])]
    .map((service) => ({
      name: service.name,
      path: (cds.services[service.name] as { path?: string } | undefined)?.path ?? '',
      entities: Object.keys(service.entities ?? {}),
    }))
    .filter((service) => service.path.startsWith('/'));

const columns = async (table: string) =>
  (
    await sql(
      `SELECT column_name, is_nullable, data_type FROM information_schema.columns
         WHERE table_schema = current_schema() AND table_name = '${table}'`,
    )
  ).rows as { column_name: string; is_nullable: string; data_type: string }[];

/**
 * Writes a row past the services, as a run or the reading of Cloud ALM leaves it: the columns
 * given, and something for every other column that must hold a value.
 */
const insert = async (table: string, values: Record<string, string>) => {
  const needed = (await columns(table)).filter(
    (column) => column.is_nullable === 'NO' && !(column.column_name in values),
  );
  const all: Record<string, string> = { ...values };
  for (const column of needed) {
    all[column.column_name] = /int|numeric|decimal/.test(column.data_type)
      ? '0'
      : /bool/.test(column.data_type)
        ? 'false'
        : /time|date/.test(column.data_type)
          ? "'2026-12-10T08:00:00Z'"
          : "'x'";
  }
  await sql(
    `INSERT INTO ${table} (${Object.keys(all).join(', ')}) VALUES (${Object.values(all).join(', ')})`,
  );
};

describe('a request without a sign-in', () => {
  it('gets nothing from any service: no data, no description of the data, no action', async () => {
    const services = served();
    expect(services.map((service) => service.path).sort()).toEqual([
      '/odata/v4/admin',
      '/odata/v4/audit',
      '/odata/v4/run',
      '/odata/v4/template',
    ]);
    for (const service of services) {
      for (const path of ['', '/', '/$metadata', ...service.entities.map((name) => `/${name}`)]) {
        const address = `${service.path}${path}`;
        expect((await GET(address, ANY)).status, address).toBe(401);
        // A name and a password ECF does not know are no sign-in either.
        expect((await GET(address, { ...ANY, ...as('mallory') })).status, address).toBe(401);
      }
      expect((await POST(`${service.path}/$batch`, {}, ANY)).status, service.path).toBe(401);
    }
    for (const action of ['/odata/v4/run/start', '/odata/v4/admin/stopAgents']) {
      expect((await POST(action, {}, ANY)).status, action).toBe(401);
    }
  });

  it('reaches only the addresses that are meant to be open, and none of them tells anything', async () => {
    expect((await GET('/health', ANY)).data).toEqual({ status: 'UP' });
    expect((await GET('/ready', ANY)).data).toEqual({ status: 'UP' });
    // A delivery of the git provider without a signature is not taken. (With a secret configured
    // the answer is 401: the test file of the git provider tries that.)
    expect(
      (await POST('/webhooks/github', { action: 'opened' }, ANY)).status,
    ).toBeGreaterThanOrEqual(400);
    for (const path of ['/odata/v4', '/odata/v4/', '/rest/run/Runs', '/odata/v2/run/Runs']) {
      expect((await GET(path, ANY)).status, path).not.toBe(200);
    }
  });
});

describe('the test users of the configuration file', () => {
  it('are signed in only for requests from this machine that no proxy passed on', async () => {
    const run = '/odata/v4/run/Runs';
    expect((await GET(run, { ...as('system-admin'), ...ANY })).status).toBe(200);
    // A reverse proxy on the same machine: every request of the network looks local.
    for (const header of ['x-forwarded-for', 'forwarded', 'x-real-ip']) {
      const answer = await GET(run, {
        ...as('system-admin'),
        ...ANY,
        headers: { [header]: '203.0.113.9' },
      });
      expect(answer.status, header).toBe(403);
      expect(String(answer.data)).toContain('only requests from the machine it runs on');
    }
    const forwarded = { ...ANY, headers: { 'x-forwarded-for': '203.0.113.9' } };
    expect((await GET('/ui/index.html', forwarded)).status).toBe(403);
    // What signs nobody in stays as it is.
    expect((await GET('/health', forwarded)).data).toEqual({ status: 'UP' });
    expect((await GET('/ready', forwarded)).data).toEqual({ status: 'UP' });
  });
});

describe('the services', () => {
  it('take no row from anyone: what they show is changed by actions only', async () => {
    const id = '1b4e28ba-2fa1-41d2-883f-0016d3cca427';
    for (const service of served()) {
      for (const entity of service.entities) {
        const set = `${service.path}/${entity}`;
        for (const user of ROLES) {
          const who = { ...ANY, ...as(user) };
          const answers = [
            await POST(set, { ID: id }, who),
            await PATCH(`${set}(${id})`, { status: 'completed' }, who),
            await PATCH(`${set}('${id}')`, { status: 'completed' }, who),
            await PUT(`${set}(${id})`, { status: 'completed' }, who),
            await DELETE(`${set}(${id})`, who),
            await DELETE(`${set}('${id}')`, who),
          ];
          for (const answer of answers) {
            expect(answer.status, `${user} ${set}`).toBeGreaterThanOrEqual(400);
            expect(answer.status, `${user} ${set}`).toBeLessThan(500);
          }
        }
      }
    }
  });

  it('do not let a row be written through the row it belongs to', async () => {
    // A call of an agent with one tool call, as a run leaves them.
    const call = '2b4e28ba-2fa1-41d2-883f-0016d3cca427';
    const tool = `invocation_ID=${call},sequence=1`;
    await insert('ecf_agentinvocations', { id: `'${call}'` });
    await insert('ecf_agenttoolcalls', {
      invocation_id: `'${call}'`,
      sequence: '1',
      tool: "'read'",
    });

    const calls = '/odata/v4/run/AgentCalls';
    const read = await GET(`${calls}(${call})?$expand=toolCalls`, as('viewer'));
    expect(read.data.toolCalls).toHaveLength(1);
    for (const user of ROLES) {
      const who = { ...ANY, ...as(user) };
      const answers = [
        await POST(`${calls}(${call})/toolCalls`, { sequence: 2, tool: 'added' }, who),
        await PATCH(`${calls}(${call})/toolCalls(${tool})`, { tool: 'changed' }, who),
        await DELETE(`${calls}(${call})/toolCalls(${tool})`, who),
        await PATCH(`${calls}(${call})`, { toolCalls: [] }, who),
        await POST(
          '/odata/v4/run/AgentToolCalls',
          { invocation_ID: call, sequence: 2, tool: 'added' },
          who,
        ),
        await PATCH(`/odata/v4/run/AgentToolCalls(${tool})`, { tool: 'changed' }, who),
        await DELETE(`/odata/v4/run/AgentToolCalls(${tool})`, who),
      ];
      for (const answer of answers) {
        expect(answer.status, user).toBeGreaterThanOrEqual(400);
        expect(answer.status, user).toBeLessThan(500);
      }
    }
    const kept = await sql(
      `SELECT sequence, tool FROM ecf_agenttoolcalls WHERE invocation_id = '${call}'`,
    );
    expect(kept.rows).toEqual([{ sequence: 1, tool: 'read' }]);
  });
});

const id = (digit: number) => `${digit}b4e28ba-2fa1-41d2-883f-0016d3cca427`;

describe('the project a request names', () => {
  it('only ever narrows what is shown: a name that is none is no name', async () => {
    // Two projects with a run each: without them every list here would be empty, and equal.
    const runs = [id(1), id(2)];
    for (const [index, project] of [id(5), id(6)].entries()) {
      await insert('ecf_projects', { id: `'${project}'`, name: `'Project ${index + 1}'` });
      await insert('ecf_runs', {
        id: `'${runs[index]}'`,
        project_id: `'${project}'`,
        status: "'completed'",
        state: "'{}'",
      });
    }
    const shownTo = async (headers: Record<string, string>) =>
      (
        (await GET('/odata/v4/run/Runs', { ...as('viewer'), headers })).data.value as {
          ID: string;
        }[]
      )
        .map((run) => run.ID)
        .sort();
    const all = (await GET('/odata/v4/run/Projects', as('viewer'))).data.value as unknown[];
    expect(all).toHaveLength(2);
    expect(await shownTo({})).toEqual(runs);
    for (const named of ["' or '1'='1", 'x'.repeat(200), '*', '../..', '%']) {
      expect(await shownTo({ 'ECF-Project': named }), named).toEqual(runs);
    }
    // A project that is named shows its own rows only.
    expect(await shownTo({ 'ECF-Project': id(5) })).toEqual([id(1)]);
    expect(await shownTo({ 'ECF-Project': id(6) })).toEqual([id(2)]);
    // A project that is not connected shows nothing, and never another project's rows.
    expect(await shownTo({ 'ECF-Project': id(7) })).toEqual([]);
    expect((await GET('/odata/v4/run/Projects', as('viewer'))).data.value).toEqual(all);
  });
});

describe('the files of the UI', () => {
  it('come with the policy that keeps foreign scripts and frames out', async () => {
    for (const path of ['/ui/', '/ui/index.html', '/ui/app.js']) {
      const answer = await GET(path, ANY);
      expect(answer.status, path).toBe(200);
      expect(answer.headers['content-security-policy'], path).toBe(UI_POLICY);
      expect(answer.headers['x-content-type-options'], path).toBe('nosniff');
    }
    expect(UI_POLICY).toContain("frame-ancestors 'none'");
    expect(UI_POLICY).toContain("object-src 'none'");
    expect(UI_POLICY).not.toContain('unsafe-eval');
    expect(UI_POLICY).not.toMatch(/script-src[^;]*'unsafe-inline'/);
    expect(UI_POLICY).not.toMatch(/script-src[^;]*(\*|data:|blob:)/);
  });

  it('are the files of the UI only: no path leaves its folder', async () => {
    const name = `${ui.split('/').pop()}.secret`;
    for (const path of [
      `/ui/../${name}`,
      `/ui/..%2F${name}`,
      `/ui/%2e%2e/${name}`,
      `/ui/..%5C${name}`,
      `/ui/....//${name}`,
      '/ui/../package.json',
      '/ui/%2e%2e%2fpackage.json',
      '/ui/..%2F..%2F..%2Fetc%2Fpasswd',
    ]) {
      const answer = await GET(path, { ...ANY, transformResponse: (body: unknown) => body });
      expect(answer.status, path).not.toBe(200);
      expect(String(answer.data), path).not.toContain('not for anyone');
    }
    // The UI is read, never written.
    expect((await POST('/ui/index.html', {}, ANY)).status).not.toBe(200);
    expect((await PUT('/ui/app.js', {}, ANY)).status).not.toBe(200);
    expect((await DELETE('/ui/app.js', ANY)).status).not.toBe(200);
  });
});
