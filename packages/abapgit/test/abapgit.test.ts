import { describe, expect, it } from 'vitest';
import {
  changesBetween,
  decodeName,
  encodeName,
  parseFileName,
  readRepository,
  WRITE_ORDER,
} from '../src/index.ts';
import { classXml, packageXml, progXml, promotions, settings } from './fixture.ts';

const read = (files: Map<string, string>, rootPackage = 'ZPROMO') =>
  readRepository(files, { rootPackage });

describe('file names', () => {
  it('tell object, type and part', () => {
    expect(parseFileName('zcl_promo.clas.abap')).toEqual({
      name: 'ZCL_PROMO',
      type: 'CLAS',
      part: 'main',
      extension: 'abap',
    });
    expect(parseFileName('zcl_promo.clas.locals_imp.abap')).toMatchObject({ part: 'locals_imp' });
    expect(parseFileName('zcl_promo.clas.xml')).toMatchObject({ part: 'xml', extension: 'xml' });
    expect(parseFileName('zi_promo.ddls.asddls')).toMatchObject({ type: 'DDLS', part: 'main' });
    expect(parseFileName('package.devc.xml')).toMatchObject({ type: 'DEVC', part: 'xml' });
  });

  it('decode namespaces and escaped characters, and encode them back', () => {
    expect(parseFileName('#abc#cl_x.clas.abap')?.name).toBe('/ABC/CL_X');
    expect(decodeName('z%3cfoo%3e')).toBe('Z<FOO>');
    for (const name of ['/ABC/CL_X', 'ZCL_PROMO', 'Z<FOO>']) {
      expect(decodeName(encodeName(name))).toBe(name);
    }
    expect(encodeName('/ABC/CL_X')).toBe('#abc#cl_x');
  });

  it('are none for files that are no part of an object', () => {
    for (const name of [
      'README.md',
      '.abapgit.xml',
      'zcl_x.abap',
      '.clas.abap',
      'a.b.c.d.e',
      'z.cl_s.abap',
      'zcl_x.clas.',
    ]) {
      expect(parseFileName(name), name).toBeUndefined();
    }
  });
});

describe('reading a repository', () => {
  it('finds the objects, their packages and what their metadata says', () => {
    const repository = read(promotions());
    expect(repository.problems).toEqual([]);
    expect(repository.settings).toEqual({
      startingFolder: 'src',
      folderLogic: 'PREFIX',
      masterLanguage: 'E',
    });
    expect(
      repository.objects.map((object) => `${object.type} ${object.name} in ${object.package}`),
    ).toEqual([
      'BDEF ZI_PROMO in ZPROMO',
      'CLAS ZBP_I_PROMO in ZPROMO',
      'CLAS ZCL_PROMO_RULES in ZPROMO_UTIL',
      'DDLS ZI_PROMO in ZPROMO',
      'DEVC ZPROMO in ZPROMO',
      'DEVC ZPROMO_UTIL in ZPROMO_UTIL',
      'TABL ZPROMO_A in ZPROMO',
    ]);
    const rules = repository.objects.find((object) => object.name === 'ZCL_PROMO_RULES');
    expect(rules).toMatchObject({
      description: 'Business rules & checks',
      folder: 'util',
      supported: true,
    });
    expect(rules?.sources.map((source) => source.part)).toEqual(['main', 'testclasses']);
    expect(rules?.values).toMatchObject({ VSEOCLASS: { CLSNAME: 'ZCL_PROMO_RULES', STATE: '1' } });
    const descriptions = Object.fromEntries(
      repository.objects.map((object) => [`${object.type} ${object.name}`, object.description]),
    );
    expect(descriptions).toMatchObject({
      'BDEF ZI_PROMO': 'Behaviour of promotions',
      'DDLS ZI_PROMO': 'Promotion',
      'DEVC ZPROMO_UTIL': 'Helpers of promotions',
      'TABL ZPROMO_A': 'Promotions',
    });
    expect(repository.ignored).toEqual([
      { path: 'README.md', message: 'Outside the starting folder.' },
    ]);
  });

  it('reads metadata as abapGit writes it: with a byte order mark, and below METADATA', () => {
    const files = promotions();
    files.set(
      'src/zui_promo_o4.srvb.xml',
      `\uFEFF<?xml version="1.0" encoding="utf-8"?>
<abapGit version="v1.0.0" serializer="LCL_OBJECT_SRVB" serializer_version="v1.0.0">
 <asx:abap xmlns:asx="http://www.sap.com/abapxml" version="1.0">
  <asx:values>
   <SRVB>
    <METADATA>
     <NAME>ZUI_PROMO_O4</NAME>
     <TYPE>SRVB/SVB</TYPE>
     <DESCRIPTION>Promotions, OData V4</DESCRIPTION>
    </METADATA>
   </SRVB>
  </asx:values>
 </asx:abap>
</abapGit>
`,
    );
    const binding = read(files).objects.find((object) => object.type === 'SRVB');
    expect(binding?.description).toBe('Promotions, OData V4');
    // The layout between elements is no value.
    expect(binding?.values).toEqual({
      SRVB: {
        METADATA: { NAME: 'ZUI_PROMO_O4', TYPE: 'SRVB/SVB', DESCRIPTION: 'Promotions, OData V4' },
      },
    });
  });

  it('names packages by folder name with the folder logic FULL', () => {
    const files = promotions();
    files.set('.abapgit.xml', settings('FULL'));
    files.set(
      'src/zpromo_tools/package.devc.xml',
      files.get('src/util/package.devc.xml') as string,
    );
    files.set('src/zpromo_tools/zcl_x.clas.xml', classXml('ZCL_X', 'X'));
    const repository = read(files);
    const packageOf = (name: string) =>
      repository.objects.find((object) => object.name === name)?.package;
    expect(packageOf('ZCL_X')).toBe('ZPROMO_TOOLS');
    expect(packageOf('ZCL_PROMO_RULES')).toBe('UTIL');
  });

  it('takes the package a manifest names for a folder', () => {
    const repository = readRepository(promotions(), {
      rootPackage: 'zpromo',
      folders: { util: 'zpromo_helpers' },
    });
    expect(repository.objects.find((object) => object.name === 'ZCL_PROMO_RULES')?.package).toBe(
      'ZPROMO_HELPERS',
    );
    expect(repository.objects.find((object) => object.name === 'ZI_PROMO')?.package).toBe('ZPROMO');
  });

  it('reads the starting folder .abapgit.xml names', () => {
    const files = new Map([
      ['.abapgit.xml', settings('PREFIX', '/abap/src/')],
      ['abap/src/zcl_x.clas.abap', 'x'],
      ['abap/src/zcl_x.clas.xml', classXml('ZCL_X', 'X')],
      ['src/zcl_y.clas.xml', classXml('ZCL_Y', 'Y')],
    ]);
    const repository = read(files);
    expect(repository.objects.map((object) => object.name)).toEqual(['ZCL_X']);
    expect(repository.ignored.map((remark) => remark.path)).toEqual(['src/zcl_y.clas.xml']);
  });

  it('reports objects of types the deployment cannot write', () => {
    const files = promotions();
    files.set('src/zpromo_report.prog.abap', 'REPORT zpromo_report.');
    files.set('src/zpromo_report.prog.xml', progXml('ZPROMO_REPORT'));
    const report = read(files).objects.find((object) => object.type === 'PROG');
    expect(report).toMatchObject({ name: 'ZPROMO_REPORT', supported: false });
  });

  it('says what is wrong with files that are not in abapGit format', () => {
    const files = promotions();
    files.delete('.abapgit.xml');
    files.delete('src/zbp_i_promo.clas.xml');
    files.set('src/zi_promo.ddls.xml', '<not><abapgit/></not>');
    files.set('src/other/zcl_promo_rules.clas.abap', 'CLASS zcl_promo_rules DEFINITION. ENDCLASS.');
    expect(read(files).problems.map((problem) => problem.message)).toEqual([
      'The repository has no .abapgit.xml, so it is not in abapGit format.',
      'CLAS ZCL_PROMO_RULES has files in more than one folder: "other", "util".',
      'CLAS ZBP_I_PROMO has no metadata file; abapGit writes one for every object.',
      'The metadata of DDLS ZI_PROMO cannot be read: it holds no values of abapGit.',
    ]);
    expect(read(files).objects.map((object) => object.name)).not.toContain('ZCL_PROMO_RULES');
  });

  it('reads by the settings it is given, whatever the files of the revision say', () => {
    // The change says its objects are in another folder, and that a folder names its package.
    const files = promotions();
    files.set('.abapgit.xml', settings('FULL', '/other/'));
    files.set('other/zhr_payroll/zcl_payroll.clas.xml', classXml('ZCL_PAYROLL', 'Payroll'));
    const own = read(files);
    expect(own.objects.map((object) => `${object.name} in ${object.package}`)).toEqual([
      'ZCL_PAYROLL in ZHR_PAYROLL',
    ]);

    // Read by the settings of the protected branch, nothing of that takes effect.
    const governed = readRepository(files, { rootPackage: 'ZPROMO', settings: settings() });
    expect(governed.settings).toMatchObject({ startingFolder: 'src', folderLogic: 'PREFIX' });
    expect(governed.objects.map((object) => object.name)).not.toContain('ZCL_PAYROLL');
    expect(governed.objects.find((object) => object.name === 'ZCL_PROMO_RULES')?.package).toBe(
      'ZPROMO_UTIL',
    );
    expect(governed.ignored.map((remark) => remark.path)).toContain(
      'other/zhr_payroll/zcl_payroll.clas.xml',
    );
  });

  it('refuses a name of an object or a package that has the form of no name', () => {
    const files = new Map([
      ['.abapgit.xml', settings('FULL')],
      // `%2f` is a slash and `%2e` a dot: the name would be a path.
      ['src/x%2f%2e%2e%2fy.clas.xml', classXml('X', 'X')],
      ['src/zcl_ok.clas.xml', classXml('ZCL_OK', 'Fine')],
      ['src/#abc#cl_ok.clas.xml', classXml('/ABC/CL_OK', 'With a namespace')],
      ['src/z%3fx/zcl_in.clas.xml', classXml('ZCL_IN', 'In a folder with an odd name')],
    ]);
    expect(read(files).problems).toEqual([
      {
        path: 'src/x%2f%2e%2e%2fy.clas.xml',
        message: 'CLAS X/../Y has a name of a form that no name has.',
      },
      {
        path: 'src/z%3fx/zcl_in.clas.xml',
        message:
          'The folder "z%3fx" stands for the package Z?X, which has a name of a form that no name has.',
      },
    ]);
  });

  it('lets a folder stand for a package of the project only, when it is asked to', () => {
    const files = new Map([
      ['.abapgit.xml', settings('FULL')],
      ['src/package.devc.xml', packageXml('Promotions')],
      ['src/zpromo_tools/zcl_x.clas.xml', classXml('ZCL_X', 'X')],
      ['src/zhr_payroll/zcl_payroll.clas.xml', classXml('ZCL_PAYROLL', 'Not ours')],
      ['src/helpers/zcl_help.clas.xml', classXml('ZCL_HELP', 'Named by the manifest')],
    ]);
    const options = { rootPackage: 'ZPROMO', folders: { helpers: 'ZTOOLS_PROMO' } };
    // Read for a review or a comparison, every folder is read as abapGit reads it.
    expect(readRepository(files, options).problems).toEqual([]);

    const confined = readRepository(files, { ...options, ownPackagesOnly: true });
    expect(confined.problems).toEqual([
      {
        path: 'src/zhr_payroll/zcl_payroll.clas.xml',
        message:
          'The folder "zhr_payroll" stands for the package ZHR_PAYROLL, which is not a package of ZPROMO by its name. The manifest of the repository has to name the folder with its package before objects in it are deployed.',
      },
    ]);
    // With the folder logic PREFIX every package is one of the project by its making.
    expect(
      readRepository(promotions(), { rootPackage: 'ZPROMO', ownPackagesOnly: true }).problems,
    ).toEqual([]);
  });

  it('refuses a folder logic it does not know', () => {
    const files = promotions();
    files.set('.abapgit.xml', settings('MIXED'));
    expect(read(files).problems.map((problem) => problem.message)).toEqual([
      'The folder logic MIXED is not supported; use PREFIX or FULL.',
    ]);
  });
});

describe('what changed between two revisions (DEP-21)', () => {
  it('is nothing for the same files', () => {
    expect(changesBetween(read(promotions()), read(promotions()))).toEqual({
      writes: [],
      deletions: [],
      unsupported: [],
    });
  });

  it('is the objects whose files changed, created or deleted, never another', () => {
    const base = promotions();
    const head = promotions();
    // A change in one part of a class changes the class.
    head.set(
      'src/util/zcl_promo_rules.clas.testclasses.abap',
      'CLASS ltcl_rules DEFINITION FOR TESTING. "changed\nENDCLASS.',
    );
    // A new class.
    head.set('src/zcl_promo_new.clas.abap', 'CLASS zcl_promo_new DEFINITION PUBLIC. ENDCLASS.');
    head.set('src/zcl_promo_new.clas.xml', classXml('ZCL_PROMO_NEW', 'New'));
    // A deleted view and its behaviour.
    for (const path of [
      'src/zi_promo.ddls.asddls',
      'src/zi_promo.ddls.xml',
      'src/zi_promo.bdef.asbdef',
      'src/zi_promo.bdef.xml',
    ]) {
      head.delete(path);
    }
    // A changed table and a file outside the objects.
    head.set(
      'src/zpromo_a.tabl.xml',
      (base.get('src/zpromo_a.tabl.xml') as string).replace('Promotions', 'Price promotions'),
    );
    head.set('README.md', 'changed');

    const changes = changesBetween(read(base), read(head));
    expect(changes.writes.map((change) => `${change.kind} ${change.type} ${change.name}`)).toEqual([
      'change TABL ZPROMO_A',
      'create CLAS ZCL_PROMO_NEW',
      'change CLAS ZCL_PROMO_RULES',
    ]);
    // What uses others is deleted first: the behaviour before its view.
    expect(changes.deletions.map((change) => `${change.type} ${change.name}`)).toEqual([
      'BDEF ZI_PROMO',
      'DDLS ZI_PROMO',
    ]);
    expect(changes.deletions[0]?.object.sources[0]?.content).toContain('managed');
  });

  it('notes an object that moved to another package', () => {
    const head = promotions();
    for (const part of ['abap', 'testclasses.abap', 'xml']) {
      const from = `src/util/zcl_promo_rules.clas.${part}`;
      head.set(`src/zcl_promo_rules.clas.${part}`, head.get(from) as string);
      head.delete(from);
    }
    const [move] = changesBetween(read(promotions()), read(head)).writes;
    expect(move).toMatchObject({
      kind: 'change',
      name: 'ZCL_PROMO_RULES',
      movedFrom: 'ZPROMO_UTIL',
      object: { package: 'ZPROMO' },
    });
  });

  it('is a deletion and a creation for a rename', () => {
    const head = promotions();
    for (const part of ['abap', 'testclasses.abap', 'xml']) {
      const content = head.get(`src/util/zcl_promo_rules.clas.${part}`) as string;
      head.delete(`src/util/zcl_promo_rules.clas.${part}`);
      head.set(`src/util/zcl_promo_checks.clas.${part}`, content);
    }
    const changes = changesBetween(read(promotions()), read(head));
    expect(changes.writes.map((change) => `${change.kind} ${change.name}`)).toEqual([
      'create ZCL_PROMO_CHECKS',
    ]);
    expect(changes.deletions.map((change) => `${change.kind} ${change.name}`)).toEqual([
      'delete ZCL_PROMO_RULES',
    ]);
  });

  it('puts changed objects of types it cannot write aside, so nothing is written', () => {
    const head = promotions();
    head.set('src/zpromo_report.prog.abap', 'REPORT zpromo_report.');
    head.set('src/zpromo_report.prog.xml', progXml('ZPROMO_REPORT'));
    const changes = changesBetween(read(promotions()), read(head));
    expect(changes.writes).toEqual([]);
    expect(
      changes.unsupported.map((change) => `${change.kind} ${change.type} ${change.name}`),
    ).toEqual(['create PROG ZPROMO_REPORT']);
  });

  it('writes a package before the packages in it, whatever their names are', () => {
    const files = new Map([
      ['.abapgit.xml', settings('FULL')],
      ['src/package.devc.xml', packageXml('Root')],
      ['src/zz_parent/package.devc.xml', packageXml('Parent')],
      ['src/zz_parent/za_child/package.devc.xml', packageXml('Child')],
    ]);
    const head = readRepository(files, { rootPackage: 'ZROOT' });
    const empty = readRepository(new Map([['.abapgit.xml', settings('FULL')]]), {
      rootPackage: 'ZROOT',
    });
    expect(changesBetween(empty, head).writes.map((change) => change.name)).toEqual([
      'ZROOT',
      'ZZ_PARENT',
      'ZA_CHILD',
    ]);
    // And takes them away the other way round.
    expect(changesBetween(head, empty).deletions.map((change) => change.name)).toEqual([
      'ZA_CHILD',
      'ZZ_PARENT',
      'ZROOT',
    ]);
  });

  it('writes in an order in which what is used comes first', () => {
    expect(WRITE_ORDER.indexOf('DEVC')).toBe(0);
    expect(WRITE_ORDER.indexOf('DOMA')).toBeLessThan(WRITE_ORDER.indexOf('DTEL'));
    expect(WRITE_ORDER.indexOf('DTEL')).toBeLessThan(WRITE_ORDER.indexOf('TABL'));
    expect(WRITE_ORDER.indexOf('TABL')).toBeLessThan(WRITE_ORDER.indexOf('DDLS'));
    expect(WRITE_ORDER.indexOf('BDEF')).toBeLessThan(WRITE_ORDER.indexOf('CLAS'));
    expect(WRITE_ORDER.indexOf('SRVD')).toBeLessThan(WRITE_ORDER.indexOf('SRVB'));
  });
});
