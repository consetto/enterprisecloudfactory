import { join } from 'node:path';
import cds from '@sap/cds';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  FIXED_LISTS,
  namesOf,
  projectsOf,
  READ_RULES,
  reaches,
  testUsersReachAll,
  UNBOUND,
  withinProjects,
} from '../../srv/access/project-access.ts';

const ROOT = join(import.meta.dirname, '..', '..');

interface Definition {
  kind: string;
  elements?: Record<string, unknown>;
  actions?: Record<string, unknown>;
}
let definitions: Record<string, Definition>;
const inService = (kind: string) =>
  Object.entries(definitions)
    .filter(([name, definition]) => name.startsWith('RunService.') && definition.kind === kind)
    .map(([name, definition]) => [name.slice('RunService.'.length), definition] as const);

beforeAll(async () => {
  const model = cds.compile.for.nodejs(await cds.load(join(ROOT, 'srv', 'index.cds')));
  definitions = model.definitions as unknown as Record<string, Definition>;
});

/**
 * The run service asks for every read and every operation which project it belongs to
 * (requirements NFR-01, D30). What it does not know, it refuses. These tests fail when
 * something is added to the service and nobody said where it belongs.
 */
describe('the way from what the run service shows to a project', () => {
  it('is known for every entity, by a column the entity has', () => {
    const entities = inService('entity').filter(([name]) => !FIXED_LISTS.has(name));
    expect(entities.length).toBeGreaterThan(20);
    for (const [name, definition] of entities) {
      const rule = READ_RULES[name];
      expect(rule, name).toBeDefined();
      expect(Object.keys(definition.elements ?? {}), name).toContain(rule?.column);
    }
    // And no rule is for an entity that is gone.
    expect(Object.keys(READ_RULES).sort()).toEqual(entities.map(([name]) => name).sort());
  });

  it('is not asked for a fixed list of codes, which is in no table and names no project', () => {
    const entities = new Map(inService('entity'));
    expect(FIXED_LISTS.size).toBeGreaterThan(0);
    for (const name of FIXED_LISTS) {
      const definition = entities.get(name) as Record<string, unknown> | undefined;
      expect(definition, name).toBeDefined();
      // Not stored: its rows are written in the code, so it can hold nothing of a project.
      expect(definition?.['@cds.persistence.skip'], name).toBe(true);
      expect(definition?.['@readonly'], name).toBe(true);
      expect(READ_RULES[name], name).toBeUndefined();
    }
  });

  it('is known for every operation that belongs to no row', () => {
    const unbound = [...inService('action'), ...inService('function')].map(([name]) => name);
    expect(unbound.sort()).toEqual(Object.keys(UNBOUND).sort());
  });

  it('is the project of the row for every operation on a row', () => {
    for (const [name, definition] of inService('entity')) {
      if (Object.keys(definition.actions ?? {}).length === 0) continue;
      expect(READ_RULES[name], name).toEqual({ by: 'project', column: 'project_ID' });
    }
  });

  it('is a condition no row meets for a person who reaches no project', () => {
    for (const rule of Object.values(READ_RULES)) {
      expect(withinProjects(rule, [])).toEqual([{ val: 1 }, '=', { val: 2 }]);
    }
    expect(withinProjects({ by: 'project', column: 'project_ID' }, ['a', 'b'])).toEqual([
      { ref: ['project_ID'] },
      'in',
      { list: [{ val: 'a' }, { val: 'b' }] },
    ]);
  });
});

describe('the names a person is looked for under', () => {
  const user = (id: string, attr?: Record<string, unknown>) =>
    new cds.User({ id, roles: [], attr: (attr ?? {}) as Record<string, string> });

  it('are the email address of the sign-in and its name, in lower case, each once', () => {
    expect(namesOf(user('P000123', { email: ' Ada@Example.COM ' }))).toEqual([
      'p000123',
      'ada@example.com',
    ]);
    expect(namesOf(user('Ada@Example.com', { email: 'ada@example.com' }))).toEqual([
      'ada@example.com',
    ]);
    expect(namesOf(user('viewer'))).toEqual(['viewer']);
    expect(namesOf(user('viewer', { email: 42 }))).toEqual(['viewer']);
  });
});

describe('the projects a request is about', () => {
  it('are those the person reaches, narrowed by the selector of the UI and never widened', () => {
    expect(projectsOf('all', null)).toBeNull();
    expect(projectsOf('all', 'p1')).toEqual(['p1']);
    expect(projectsOf(['p1', 'p2'], null)).toEqual(['p1', 'p2']);
    expect(projectsOf(['p1', 'p2'], 'p2')).toEqual(['p2']);
    expect(projectsOf(['p1', 'p2'], 'p3')).toEqual([]);
    expect(projectsOf([], 'p1')).toEqual([]);
    expect(reaches('all', 'p9')).toBe(true);
    expect(reaches(['p1'], 'p1')).toBe(true);
    expect(reaches(['p1'], 'p2')).toBe(false);
    expect(reaches(['p1'], null)).toBe(false);
    expect(reaches(['p1'], undefined)).toBe(false);
  });
});

describe('the test users of the configuration file', () => {
  const env = (kind: string | undefined, testUsers?: string) => ({
    requires: { auth: kind === undefined ? {} : { kind } },
    ecf: { access: testUsers === undefined ? {} : { testUsers } },
  });

  it('reach every project on a developer machine, unless the installation has them checked', () => {
    expect(testUsersReachAll(env('mocked'))).toBe(true);
    expect(testUsersReachAll(env('basic'))).toBe(true);
    expect(testUsersReachAll(env('mocked', 'checked'))).toBe(false);
  });

  it('are the only ones: with an identity service nobody reaches a project unchecked', () => {
    for (const kind of ['xsuaa', 'ias', 'jwt']) {
      expect(testUsersReachAll(env(kind)), kind).toBe(false);
      expect(testUsersReachAll(env(kind, 'all')), kind).toBe(false);
    }
  });
});
