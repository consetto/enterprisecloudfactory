import { describe, expect, it } from 'vitest';
import { readManifest, rootPackageIn } from '../../srv/git/manifest.ts';

const FULL = `schema: ecf/manifest/v1
abap:
  package: zproject
  packageIn: { sandbox: $PROJECT }
  folders: { util: ZPROJECT_UTIL, "util/rules": ZPROJECT_RULES }
  newPackages:
    development: { softwareComponent: HOME, transportLayer: zdev }
`;

describe('the manifest of an ABAP repository (GIT-09)', () => {
  it('says the package of the starting folder, per role where it differs, and how new packages are set up', () => {
    const read = readManifest(FULL);
    if (!('manifest' in read)) throw new Error(read.problems.join(' '));
    expect(read.manifest).toEqual({
      package: 'ZPROJECT',
      packageIn: { sandbox: '$PROJECT' },
      folders: { util: 'ZPROJECT_UTIL', 'util/rules': 'ZPROJECT_RULES' },
      newPackages: { development: { softwareComponent: 'HOME', transportLayer: 'ZDEV' } },
    });
    expect(rootPackageIn(read.manifest, 'sandbox')).toBe('$PROJECT');
    expect(rootPackageIn(read.manifest, 'development')).toBe('ZPROJECT');
  });

  it('needs nothing but the package', () => {
    expect(readManifest('schema: ecf/manifest/v1\nabap: { package: "$TMP_X" }\n')).toEqual({
      manifest: { package: '$TMP_X', packageIn: {}, folders: {}, newPackages: {} },
    });
  });

  it.each([
    ['', ['The manifest is not a mapping of keys to values.']],
    ['schema: ecf/manifest/v2\nabap: { package: ZP }\n', ['schema must be "ecf/manifest/v1".']],
    ['schema: ecf/manifest/v1\n', ['abap is missing.']],
    [
      'schema: ecf/manifest/v1\nabap: { package: "Z P" }\n',
      ['abap.package is not the name of a package.'],
    ],
    [
      'schema: ecf/manifest/v1\nabap: { package: ZP, target: PRD }\nowner: me\n',
      ['The manifest has an unknown key "owner".', 'abap has an unknown key "target".'],
    ],
    [
      'schema: ecf/manifest/v1\nabap: { package: ZP, packageIn: { production: ZP } }\n',
      ['abap.packageIn has an unknown key "production".'],
    ],
    [
      'schema: ecf/manifest/v1\nabap: { package: ZP, folders: { "../x": ZX } }\n',
      ['abap.folders: "../x" is not a folder below the starting folder.'],
    ],
    [
      'schema: ecf/manifest/v1\nabap: { package: ZP, newPackages: { development: { transportLayer: ZDEV } } }\n',
      ['abap.newPackages.development names a transport layer without a software component.'],
    ],
    [
      'schema: ecf/manifest/v1\nabap: { package: ZP, package: ZQ }\n',
      [expect.stringContaining('not valid YAML')],
    ],
  ])('refuses a manifest that is not in the form (%#)', (text, problems) => {
    expect(readManifest(text)).toEqual({ problems });
  });
});
