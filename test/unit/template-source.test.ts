import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { validateTemplate } from '@ecf/core';
import { readTemplate } from '@ecf/template-schema';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FolderTemplates } from '../../srv/templates/source.ts';

const ROOT = join(import.meta.dirname, '..', '..');

describe('templates in a folder', () => {
  let folder: string;
  let source: FolderTemplates;

  beforeAll(async () => {
    folder = await mkdtemp(join(tmpdir(), 'ecf-templates-'));
    await mkdir(join(folder, 'templates', 'review', 'roles'), { recursive: true });
    await writeFile(join(folder, 'templates', 'review', 'template.yaml'), 'id: review\n');
    await writeFile(join(folder, 'templates', 'review', 'roles', 'reviewer.md'), 'A reviewer.');
    // Not templates: a folder without the file, a file, and names no template can have.
    await mkdir(join(folder, 'templates', 'empty'));
    await writeFile(join(folder, 'templates', 'notes.txt'), 'x');
    await mkdir(join(folder, 'templates', 'Upper'));
    await writeFile(join(folder, 'templates', 'Upper', 'template.yaml'), 'id: upper\n');
    // Outside the template, and a link that points there.
    await writeFile(join(folder, 'secret.txt'), 'not for agents');
    await symlink(join(folder, 'secret.txt'), join(folder, 'templates', 'review', 'link.md'));
    await symlink(
      join(folder, 'templates', 'review', 'roles'),
      join(folder, 'templates', 'review', 'alias'),
    );
    await writeFile(join(folder, 'templates', 'review', 'large.md'), 'x'.repeat(300_000));
    source = new FolderTemplates(join(folder, 'templates'));
  });

  afterAll(async () => {
    await rm(folder, { recursive: true, force: true });
  });

  it('lists the folders that hold a template', async () => {
    expect(await source.list()).toEqual(['review']);
    expect(await new FolderTemplates(join(folder, 'nowhere')).list()).toEqual([]);
  });

  it('loads a template with the files beside it', async () => {
    const loaded = await source.load('review');
    expect(loaded?.text).toBe('id: review\n');
    expect(loaded?.location).toBe(join(folder, 'templates', 'review', 'template.yaml'));
    expect(await loaded?.file('roles/reviewer.md')).toBe('A reviewer.');
    expect(await loaded?.file('roles/nobody.md')).toBeUndefined();
    expect(await loaded?.file('roles')).toBeUndefined();
  });

  it('loads nothing whose name is no template name', async () => {
    for (const name of [
      'unknown',
      'empty',
      'Upper',
      '../templates/review',
      'review/roles',
      '.',
      '',
    ]) {
      expect(await source.load(name), name).toBeUndefined();
    }
  });

  it('gives out no file from outside the template, whatever the path or link', async () => {
    const loaded = await source.load('review');
    for (const path of ['../../secret.txt', '/etc/hosts', 'link.md', 'roles/../../../secret.txt']) {
      expect(await loaded?.file(path), path).toBeUndefined();
    }
    // A link that stays inside is a file like any other.
    expect(await loaded?.file('alias/reviewer.md')).toBe('A reviewer.');
  });

  it('refuses a file too large to be a text for people or agents', async () => {
    const loaded = await source.load('review');
    await expect(loaded?.file('large.md')).rejects.toThrow('large.md is larger than 262144 bytes');
  });
});

describe('the templates delivered with ECF', () => {
  it('are valid, with every file they refer to', async () => {
    const source = new FolderTemplates(join(ROOT, 'templates'));
    const names = await source.list();
    expect(names).toEqual([
      'abap-change',
      'abap-feature',
      'abap-generate',
      'approval-only',
      'code-review',
      'feature-check',
      'requirement-review',
    ]);
    for (const name of names) {
      const loaded = await source.load(name);
      const read = readTemplate(loaded?.text as string);
      expect(read.problems, name).toEqual([]);
      const template = read.template as NonNullable<typeof read.template>;
      expect(template.id, name).toBe(name);
      const files = new Set<string>();
      for (const step of template.stages.flatMap((stage) => stage.steps ?? [])) {
        if (step.type !== 'agent') continue;
        for (const path of [step.role, step.criteria, ...(step.knowledge ?? [])]) {
          if (path !== undefined && (await loaded?.file(path)) !== undefined) files.add(path);
        }
      }
      const checked = validateTemplate(template, {
        stepProblems: () => [],
        fileExists: (path) => files.has(path),
      });
      expect(checked.problems, name).toEqual([]);
    }
  });

  it('include one that needs nothing installed to run', async () => {
    const source = new FolderTemplates(join(ROOT, 'templates'));
    const loaded = await source.load('approval-only');
    const { template } = readTemplate(loaded?.text as string);
    expect(template?.stages.flatMap((stage) => stage.steps ?? [])).toEqual([]);
  });
});
