/**
 * Contract tests: what Enterprise Cloud Factory relies on in the interfaces of SAP Cloud ALM,
 * checked against a real tenant. They only read.
 *
 * They run when a tenant is configured and are skipped otherwise, loudly:
 *
 *   ECF_CONTRACT_ENV_FILE=/path/to/file npm run test:contract
 *
 * The file sets CALM_TENANT, CALM_REGION, CALM_CLIENT_ID and CALM_CLIENT_SECRET, like the env file
 * of calmcp. Use a test tenant. Never commit such a file, and never name a tenant in a test.
 */

import { compareTimestamps, timestampBefore, type WorkItemKind } from '@ecf/core';
import { describe, expect, it } from 'vitest';
import { CloudAlmWorkItems, ConfigError, createCloudAlmClients } from '../src/index.ts';

const envFile = process.env.ECF_CONTRACT_ENV_FILE;
if (envFile) process.loadEnvFile(envFile);

const { CALM_TENANT, CALM_REGION, CALM_CLIENT_ID, CALM_CLIENT_SECRET } = process.env;
const configured = Boolean(CALM_TENANT && CALM_REGION && CALM_CLIENT_ID && CALM_CLIENT_SECRET);
if (!configured) {
  // Where the contract tests are asked for, as before a release, skipping them is a failure.
  if (process.env.ECF_CONTRACT_REQUIRED === '1') {
    throw new Error('ECF_CONTRACT_REQUIRED is set, and no tenant of Cloud ALM is configured.');
  }
  console.warn('Contract tests against Cloud ALM are SKIPPED: no tenant is configured.');
}

interface Feature {
  uuid: string;
  displayId: string;
  modifiedAt: string;
  statusCode: string;
}

interface Task {
  id: string;
  projectId: string;
  type: string;
  status: string;
  lastChangedTimestamp: string;
}

const LONG_AGO = '2000-01-01T00:00:00Z';
const tomorrow = () => new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();

describe.skipIf(!configured)('Cloud ALM, as Enterprise Cloud Factory reads it', () => {
  const clients = configured
    ? createCloudAlmClients(
        {
          tenant: CALM_TENANT as string,
          region: CALM_REGION as string,
          clientId: CALM_CLIENT_ID as string,
          clientSecret: CALM_CLIENT_SECRET as string,
        },
        // A small share: these tests must not get in the way of people working in the tenant.
        { share: { requests: 20, windowMs: 5000 } },
      )
    : undefined;
  const calm = () => clients as NonNullable<typeof clients>;

  it('lists features with the fields the reader stores', async () => {
    const page = await calm().listOData('features', 'Features', {
      select: 'uuid,displayId,modifiedAt,statusCode',
      orderby: 'modifiedAt desc',
      top: 3,
    });
    const features = page.value as Feature[];
    expect(features.length).toBeGreaterThan(0);
    for (const feature of features) {
      expect(feature.uuid).toMatch(/^[0-9a-f-]{36}$/i);
      expect(typeof feature.displayId).toBe('string');
      expect(typeof feature.statusCode).toBe('string');
      expect(Number.isNaN(Date.parse(feature.modifiedAt))).toBe(false);
    }
    // Newest first, as asked.
    const times = features.map((feature) => Date.parse(feature.modifiedAt));
    expect(times).toEqual([...times].sort((a, b) => b - a));
  });

  it('finds features by their modification time (CALM-02)', async () => {
    const newest = (
      await calm().listOData('features', 'Features', {
        select: 'uuid,modifiedAt',
        orderby: 'modifiedAt desc',
        top: 1,
      })
    ).value[0] as Feature;
    const justBefore = new Date(Date.parse(newest.modifiedAt) - 1000).toISOString();

    const since = (await calm().listOData('features', 'Features', {
      filter: `modifiedAt gt ${justBefore}`,
      select: 'uuid,modifiedAt',
    })) as { value: Feature[] };
    expect(since.value.map((feature) => feature.uuid)).toContain(newest.uuid);
    for (const feature of since.value) {
      expect(Date.parse(feature.modifiedAt)).toBeGreaterThan(Date.parse(justBefore));
    }

    const none = await calm().listOData('features', 'Features', {
      filter: `modifiedAt gt ${tomorrow()}`,
      select: 'uuid',
    });
    expect(none.value).toEqual([]);
  });

  it('finds the tasks of a project by their change time (CALM-02)', async () => {
    const projects = (await calm().getRest('projects', '/projects')) as { id: string }[];
    expect(projects.length).toBeGreaterThan(0);

    let found: { projectId: string; tasks: Task[] } | undefined;
    for (const project of projects.slice(0, 5)) {
      const query = `?projectId=${project.id}&lastChangedTimestamp=${encodeURIComponent(`gt:${LONG_AGO}`)}`;
      const tasks = (await calm().getRest('tasks', '/tasks', query)) as Task[];
      expect(Array.isArray(tasks)).toBe(true);
      if (tasks.length > 0) {
        found = { projectId: project.id, tasks };
        break;
      }
    }
    expect(found, 'one of the first five projects has tasks').toBeDefined();
    const { projectId, tasks } = found as NonNullable<typeof found>;
    for (const task of tasks) {
      expect(typeof task.id).toBe('string');
      expect(task.projectId).toBe(projectId);
      expect(typeof task.type).toBe('string');
      expect(typeof task.status).toBe('string');
      expect(Date.parse(task.lastChangedTimestamp)).toBeGreaterThan(Date.parse(LONG_AGO));
    }

    // The filter is strict: nothing has changed after tomorrow.
    const later = `?projectId=${projectId}&lastChangedTimestamp=${encodeURIComponent(`gt:${tomorrow()}`)}`;
    expect(await calm().getRest('tasks', '/tasks', later)).toEqual([]);

    // And it cuts where it says: only the newest task has changed after the second newest.
    const sorted = [...tasks].sort(
      (a, b) => Date.parse(b.lastChangedTimestamp) - Date.parse(a.lastChangedTimestamp),
    );
    const cut = sorted.find(
      (task) => task.lastChangedTimestamp !== sorted[0]?.lastChangedTimestamp,
    );
    if (cut) {
      const after = `?projectId=${projectId}&lastChangedTimestamp=${encodeURIComponent(`gt:${cut.lastChangedTimestamp}`)}`;
      const newer = (await calm().getRest('tasks', '/tasks', after)) as Task[];
      const expected = sorted.filter(
        (task) => Date.parse(task.lastChangedTimestamp) > Date.parse(cut.lastChangedTimestamp),
      );
      expect(newer.map((task) => task.id).sort()).toEqual(expected.map((task) => task.id).sort());
    }
  });

  describe('through the work item port', () => {
    const port = () => new CloudAlmWorkItems(calm());
    let projectId: string | undefined;

    /** A project that has both tasks and features, found once. */
    async function project(): Promise<string> {
      if (projectId) return projectId;
      const projects = (await calm().getRest('projects', '/projects')) as { id: string }[];
      for (const candidate of projects.slice(0, 5)) {
        const tasks = await port().readChanged('task', candidate.id);
        const features = await port().readChanged('feature', candidate.id);
        if (tasks.items.length > 0 && features.items.length > 0) {
          projectId = candidate.id;
          return candidate.id;
        }
      }
      throw new Error('none of the first five projects has both tasks and features');
    }

    it('finds a project by its id, and none for an id Cloud ALM does not have', async () => {
      const id = await project();
      expect(await port().findProject(id)).toMatchObject({ id, name: expect.any(String) });
      expect(await port().findProject('99999999-9999-4999-8999-999999999999')).toBeUndefined();
    });

    it('lists the projects it is shown, the one found among them', async () => {
      const id = await project();
      const projects = await port().listProjects();
      expect(Array.isArray(projects)).toBe(true);
      expect(projects.find((each) => each.id === id)).toMatchObject({ name: expect.any(String) });
    });

    it.each<WorkItemKind>(['task', 'feature'])(
      'reads every %s of a project in the names of ECF',
      async (kind) => {
        const id = await project();
        const read = await port().readChanged(kind, id);
        expect(read.complete).toBe(true);
        expect(read.items.length).toBeGreaterThan(0);
        for (const item of read.items) {
          expect(item.kind).toBe(kind);
          expect(item.projectId).toBe(id);
          expect(item.type).toMatch(/^CALM[A-Z]+$/);
          expect(typeof item.fields.title).toBe('string');
          expect(typeof item.fields.status).toBe('string');
          expect(Array.isArray(item.fields.tags)).toBe(true);
        }
        expect(new Set(read.items.map((item) => item.id)).size).toBe(read.items.length);
      },
    );

    it.each<WorkItemKind>(['task', 'feature'])(
      'reads the %ss changed after a time, and only those',
      async (kind) => {
        const id = await project();
        const all = (await port().readChanged(kind, id)).items;
        const sorted = [...all].sort((a, b) => compareTimestamps(b.changedAt, a.changedAt));
        const newest = sorted[0] as (typeof all)[number];

        // After the newest change: nothing. Cloud ALM takes the time with all its digits.
        expect((await port().readChanged(kind, id, newest.changedAt)).items).toEqual([]);

        // From one second before it: exactly the work items that changed after that bound.
        const bound = timestampBefore(newest.changedAt, 1000);
        const since = (await port().readChanged(kind, id, bound)).items;
        const expected = all.filter((item) => compareTimestamps(item.changedAt, bound) > 0);
        expect(since.map((item) => item.id).sort()).toEqual(expected.map((item) => item.id).sort());
        expect(since.map((item) => item.id)).toContain(newest.id);
      },
    );

    it.each<WorkItemKind>(['task', 'feature'])(
      'reads the same %ss in several pages as in one',
      async (kind) => {
        const id = await project();
        const whole = (await port().readChanged(kind, id)).items;
        // Small pages, at most six of them, so that the read needs several requests.
        const pageSize = Math.max(1, Math.ceil(whole.length / 3) - 1);
        const paged = await new CloudAlmWorkItems(calm(), { pageSize }).readChanged(kind, id);
        expect(paged.complete).toBe(true);
        const key = (items: typeof whole) =>
          items.map((item) => `${item.id} ${item.changedAt}`).sort();
        expect(key([...paged.items])).toEqual(key([...whole]));
      },
    );
  });

  it('does not write: this connection was built to read', async () => {
    await expect(calm().create('tasks', 'tasks', {})).rejects.toBeInstanceOf(ConfigError);
  });
});
