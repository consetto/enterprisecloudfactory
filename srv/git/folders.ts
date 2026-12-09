/**
 * The folders of a repository that hold development objects, by its governing files: for ABAP
 * the starting folder that `.abapgit.xml` names.
 */
import { readRepository, SETTINGS_FILE } from '@ecf/abapgit';
import type { GitRepository } from '@ecf/core';

/**
 * @param governing The commit of the protected branch the settings are read from.
 * @returns The folders, each written like `src/`. Empty when the whole repository holds objects.
 */
export async function mappedFolders(
  repository: GitRepository,
  governing: string,
): Promise<string[]> {
  const settings = await repository.file(governing, SETTINGS_FILE);
  const read = readRepository(new Map(settings === null ? [] : [[SETTINGS_FILE, settings]]), {
    rootPackage: 'X',
  });
  const folder = read.settings.startingFolder;
  return folder === '' ? [] : [`${folder}/`];
}
