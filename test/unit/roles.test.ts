import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ROLE_NAMES, ROLES } from '@ecf/core';
import cds from '@sap/cds';
import { describe, expect, it } from 'vitest';

/**
 * Roles are named in four places: the core domain, the security descriptor for XSUAA, the mocked
 * users for development, and the services. The core is the source; the others must agree with it.
 */
const ROOT = join(import.meta.dirname, '..', '..');

interface SecurityDescriptor {
  scopes: { name: string; description: string }[];
  'role-templates': { name: string; description: string; 'scope-references': string[] }[];
  'role-collections': { name: string; 'role-template-references': string[] }[];
}

describe('roles', () => {
  const descriptor = JSON.parse(
    readFileSync(join(ROOT, 'xs-security.json'), 'utf8'),
  ) as SecurityDescriptor;

  it('are delivered to XSUAA as scopes, role templates and role collections', () => {
    expect(descriptor.scopes.map((scope) => scope.name)).toEqual(
      ROLE_NAMES.map((role) => `$XSAPPNAME.${role}`),
    );
    expect(descriptor['role-templates'].map((template) => template.name)).toEqual(ROLE_NAMES);
    for (const template of descriptor['role-templates']) {
      // One role, one scope: a role template never grants a second role.
      expect(template['scope-references']).toEqual([`$XSAPPNAME.${template.name}`]);
      expect(template.description).toBe(ROLES[template.name as keyof typeof ROLES]);
    }
    expect(
      descriptor['role-collections'].flatMap(
        (collection) => collection['role-template-references'],
      ),
    ).toEqual(ROLE_NAMES.map((role) => `$XSAPPNAME.${role}`));
  });

  it('each have one mocked user for development, with that role only', () => {
    const users = (cds.env.requires.auth as { users: Record<string, { roles?: string[] } | false> })
      .users;
    // A name the configuration does not list cannot sign in.
    expect(users['*']).toBe(false);
    // CAP adds sample users of its own; none of them may hold a role of ECF.
    const holders = Object.values(users)
      .filter((user) => user !== false)
      .map((user) => user.roles ?? [])
      .filter((roles) => roles.some((role) => ROLE_NAMES.includes(role as never)));
    expect(holders).toEqual(ROLE_NAMES.map((role) => [role]));
  });

  it('are the only roles a service asks for', async () => {
    const model = await cds.load('*');
    const asked = new Set<string>();
    const collect = (value: unknown) => {
      if (typeof value === 'string') asked.add(value);
      else if (Array.isArray(value)) for (const item of value) collect(item);
    };
    const visit = (definition: Record<string, unknown>) => {
      collect(definition['@requires']);
      for (const grant of (definition['@restrict'] as { to?: unknown }[] | undefined) ?? []) {
        collect(grant.to);
      }
      for (const group of ['elements', 'actions'] as const) {
        const members = definition[group] as Record<string, Record<string, unknown>> | undefined;
        for (const member of Object.values(members ?? {})) visit(member);
      }
    };
    for (const definition of Object.values(model.definitions ?? {})) {
      visit(definition as unknown as Record<string, unknown>);
    }
    expect(asked.size).toBeGreaterThan(0);
    const builtIn = new Set(['authenticated-user', 'system-user', 'internal-user', 'any']);
    const unknown = [...asked].filter(
      (role) => !builtIn.has(role) && !ROLE_NAMES.includes(role as never),
    );
    expect(unknown).toEqual([]);
  });

  it('has no service that is open without a role', async () => {
    const model = await cds.load('*');
    const open = Object.entries(model.definitions ?? {})
      .filter(([name, definition]) => {
        const d = definition as unknown as Record<string, unknown>;
        return (
          d.kind === 'service' &&
          !name.startsWith('cds.') &&
          d['@protocol'] !== 'none' &&
          d['@requires'] === undefined
        );
      })
      .map(([name]) => name);
    expect(open).toEqual([]);
  });
});
