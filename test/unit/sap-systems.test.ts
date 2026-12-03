import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';
import { configuredDeploymentTargets, configuredSystems } from '../../srv/systems/connection.ts';

const ROOT = join(import.meta.dirname, '..', '..');

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (name === 'node_modules' || name === 'dist') return [];
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return path.endsWith('.ts') ? [path] : [];
  });
}

describe('the SAP systems agents may read (D44)', () => {
  it('are those whose ARC-1 has an address and a key, by name', () => {
    const systems = configuredSystems({
      ECF_ARC1_URL_A4H: 'http://127.0.0.1:8090/mcp',
      ECF_ARC1_KEY_A4H: 'key',
      // Half a connection is none.
      ECF_ARC1_URL_S4D: 'https://arc1.example.com/mcp',
      ECF_ARC1_KEY_QAS: 'key',
      ECF_ARC1_URL_: 'http://127.0.0.1:1/mcp',
      UNRELATED: 'x',
    });
    expect([...systems.keys()]).toEqual(['A4H']);
    expect(systems.get('A4H')?.label).toBe('A4H');
  });

  it('are none when nothing is configured', () => {
    expect(configuredSystems({}).size).toBe(0);
  });

  it('are reached by one package only: nothing else speaks to ARC-1', () => {
    const files = ['srv', 'db', 'packages'].flatMap((folder) => sourceFiles(join(ROOT, folder)));
    const importers = files
      .map((file) => relative(ROOT, file))
      .filter((file) =>
        /from\s+'@modelcontextprotocol\//.test(readFileSync(join(ROOT, file), 'utf8')),
      );
    expect(importers.length).toBeGreaterThan(0);
    expect(importers.filter((file) => !file.startsWith('packages/adapter-arc1/'))).toEqual([]);
  });
});

describe('the SAP systems ECF may deploy to', () => {
  const A4H = {
    ECF_ARC1_URL_A4H: 'http://127.0.0.1:8090/mcp',
    ECF_ARC1_KEY_A4H: 'key for reading',
    ECF_ARC1_DEPLOY_KEY_A4H: 'key for deployment',
  };

  it('are those with a key for deployment and a role', () => {
    const { targets, problems } = configuredDeploymentTargets({
      ...A4H,
      ECF_SYSTEM_ROLE_A4H: 'development',
      ECF_ARC1_URL_SBX: 'https://arc1.example.com/SBX/100/mcp',
      ECF_ARC1_DEPLOY_KEY_SBX: 'key',
      ECF_SYSTEM_ROLE_SBX: 'sandbox',
      // Read by agents only: no key for deployment.
      ECF_ARC1_URL_QAS: 'https://arc1.example.com/QAS/100/mcp',
      ECF_ARC1_KEY_QAS: 'key',
      ECF_SYSTEM_ROLE_QAS: 'development',
    });
    expect(problems).toEqual([]);
    expect([...targets].map(([name, target]) => [name, target.role, target.system.label])).toEqual([
      ['A4H', 'development', 'A4H'],
      ['SBX', 'sandbox', 'SBX'],
    ]);
  });

  it('do not include a system whose role is not said: ECF does not guess what a sandbox is', () => {
    const { targets, problems } = configuredDeploymentTargets({
      ...A4H,
      ECF_ARC1_URL_SBX: 'https://arc1.example.com/mcp',
      ECF_ARC1_DEPLOY_KEY_SBX: 'key',
      ECF_SYSTEM_ROLE_SBX: 'production',
      ECF_ARC1_DEPLOY_KEY_DEV: 'key',
      ECF_SYSTEM_ROLE_DEV: 'development',
    });
    expect(targets.size).toBe(0);
    expect(problems).toEqual([
      'The SAP system A4H has a key for deployment and no role; the role is "sandbox" or "development". ECF does not deploy to it.',
      'The SAP system DEV has a key for deployment and no address of ARC-1.',
      'The SAP system SBX has a key for deployment and the role "production"; the role is "sandbox" or "development". ECF does not deploy to it.',
    ]);
  });

  it('use another address of ARC-1 for deployment where one is given', () => {
    const { targets, problems } = configuredDeploymentTargets({
      ...A4H,
      ECF_SYSTEM_ROLE_A4H: 'sandbox',
      // Deployment only over a protected connection, as for reading.
      ECF_ARC1_DEPLOY_URL_A4H: 'http://arc1.example.com/mcp',
    });
    expect(targets.size).toBe(0);
    expect(problems).toEqual([
      'The SAP system A4H: ARC-1 is reached over https, or over http on this machine only.',
    ]);
  });

  it('never lets an agent read with the key for deployment', () => {
    // A system with a key for deployment only is no system agents may read.
    expect(
      configuredSystems({
        ECF_ARC1_URL_A4H: 'http://127.0.0.1:8090/mcp',
        ECF_ARC1_DEPLOY_KEY_A4H: 'key for deployment',
      }).size,
    ).toBe(0);
  });
});
