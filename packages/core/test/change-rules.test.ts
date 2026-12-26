import { describe, expect, it } from 'vitest';
import { isGoverningPath, judgeChange } from '../src/index.ts';

const change = (...paths: string[]) => paths.map((path) => ({ path, content: 'x' }));
const judge = (changes: { path: string; content: string | null }[], more = {}) =>
  judgeChange({ changes, binary: [], folders: ['src/'], ...more });

describe('the rules a change of an agent passes before ECF commits it', () => {
  it('lets through files of development objects, written or removed', () => {
    expect(
      judge([
        { path: 'src/zcl_tax.clas.abap', content: 'CLASS zcl_tax DEFINITION.' },
        { path: 'src/util/zcl_old.clas.abap', content: null },
      ]),
    ).toEqual([]);
  });

  it('refuses a change that touches files that govern the process', () => {
    const problems = judge(
      change(
        'src/zcl_tax.clas.abap',
        '.github/workflows/ecf-agent.yml',
        '.ecf/manifest.yaml',
        '.abapgit.xml',
        'abaplint.json',
        'src/CLAUDE.md',
        'src/.claude/settings.json',
      ),
    );
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('govern the process');
    expect(problems[0]).toContain('.github/workflows/ecf-agent.yml');
    expect(problems[0]).toContain('src/CLAUDE.md and 1 more');
  });

  it('knows governing files by folder and by name, whatever their case', () => {
    for (const path of [
      '.GitHub/workflows/x.yml',
      '.ecf/templates/a/template.yaml',
      'docs/AGENTS.md',
      'src/abaplint.jsonc',
      '.mcp.json',
      'Jenkinsfile',
      '.gitattributes',
      // In a folder of development objects as well: git and the provider read them in every folder.
      'src/.gitattributes',
      'src/sub/.gitmodules',
      'docs/CODEOWNERS',
      'src/.husky/pre-commit',
      'src/.pre-commit-config.yaml',
    ]) {
      expect(isGoverningPath(path), path).toBe(true);
    }
    for (const path of ['src/zcl_github.clas.abap', 'src/ecf/zcl_a.clas.abap', 'src/claude.txt']) {
      expect(isGoverningPath(path), path).toBe(false);
    }
  });

  it('refuses files outside the folders that hold development objects', () => {
    expect(judge(change('src/zcl_a.clas.abap', 'README.md', 'srcx/zcl_b.clas.abap'))).toEqual([
      'The change touches files outside the folders of the repository that hold development objects (src/): README.md, srcx/zcl_b.clas.abap.',
    ]);
  });

  it('lets every file through that governs nothing, where the whole repository holds objects', () => {
    // A starting folder `/`: the manifest maps no folder, because all of them hold objects.
    const whole = (...paths: string[]) =>
      judgeChange({ changes: change(...paths), binary: [], folders: [] });
    expect(whole('zcl_a.clas.abap', 'sub/zcl_b.clas.abap')).toEqual([]);
    expect(whole('zcl_a.clas.abap', '.github/workflows/build.yml').join(' ')).toContain(
      'govern the process',
    );
    expect(whole('../outside').join(' ')).toContain('no paths of a repository');
  });

  it('refuses paths that are no paths of a repository', () => {
    for (const path of ['../outside', '/etc/passwd', 'src/../.github/x', 'src\\a', 'src//a', '']) {
      expect(judge(change(path)).join(' '), path).toContain('no paths of a repository');
    }
  });

  it('refuses binary files, an empty change, and a file named twice', () => {
    expect(judgeChange({ changes: [], binary: [], folders: ['src/'] })).toEqual([
      'The change is empty: the agent changed no file.',
    ]);
    expect(
      judgeChange({ changes: change('src/a.abap'), binary: ['src/logo.png'], folders: ['src/'] }),
    ).toEqual([
      'The change holds files that are no text, which ECF does not commit: src/logo.png.',
    ]);
    expect(judge(change('src/a.abap', 'src/a.abap')).join(' ')).toContain('twice');
    // Two paths that differ only in case are one file on many machines.
    expect(judge(change('src/zcl_a.clas.abap', 'src/ZCL_A.clas.abap'))).toEqual([
      'The change names files twice: src/ZCL_A.clas.abap.',
    ]);
  });

  it('refuses a change of very many files for its number, without comparing them', () => {
    // Each file notes when it is looked at: its path or its content.
    let looked = 0;
    const many = Array.from({ length: 200_000 }, (_, index) => ({
      get path() {
        looked += 1;
        return `src/f${index}.abap`;
      },
      get content() {
        looked += 1;
        return 'x';
      },
    }));
    expect(judge(many)).toEqual(['The change touches 200000 files; 100 are the limit.']);
    expect(looked).toBe(0);
    // Up to ten times the limit the files are looked at, and what else is wrong is said too.
    const some = many.slice(0, 1000);
    expect(judge(some)).toContain('The change touches 1000 files; 100 are the limit.');
    expect(looked).toBeGreaterThanOrEqual(1000);
  });

  it('holds limits for the number of files and their size', () => {
    const many = change(...Array.from({ length: 4 }, (_, index) => `src/f${index}.abap`));
    expect(judge(many, { limits: { files: 3, bytes: 1000 } })).toEqual([
      'The change touches 4 files; 3 are the limit.',
    ]);
    expect(
      judge([{ path: 'src/a.abap', content: 'ä'.repeat(600) }], {
        limits: { files: 3, bytes: 1000 },
      }),
    ).toEqual(['The change holds 1200 bytes; 1000 are the limit.']);
  });

  it('names every broken rule at once, and only some of many paths', () => {
    const problems = judge([
      ...change(...Array.from({ length: 8 }, (_, index) => `docs/f${index}.md`)),
      ...change('.ecf/manifest.yaml'),
    ]);
    expect(problems).toHaveLength(2);
    expect(problems[1]).toContain('docs/f4.md and 3 more');
  });
});

describe('the rules for a step that writes one file', () => {
  const only = ['docs/design/3-106.md'];
  it('lets through exactly that file, wherever it lies', () => {
    expect(
      judgeChange({
        changes: [{ path: only[0] as string, content: '# Design' }],
        binary: [],
        folders: ['src/'],
        only,
      }),
    ).toEqual([]);
  });

  it('refuses every other file, also one of the folders of development objects', () => {
    expect(
      judgeChange({
        changes: [
          { path: only[0] as string, content: '# Design' },
          { path: 'src/zcl_a.clas.abap', content: 'x' },
        ],
        binary: [],
        folders: ['src/'],
        only,
      }),
    ).toEqual([
      'The change touches other files than the step writes (docs/design/3-106.md): src/zcl_a.clas.abap.',
    ]);
  });

  it('still refuses a file that governs the process, when a template names one', () => {
    expect(
      judgeChange({
        changes: [{ path: '.ecf/manifest.yaml', content: 'x' }],
        binary: [],
        folders: [],
        only: ['.ecf/manifest.yaml'],
      }).join(' '),
    ).toContain('govern the process');
  });
});
