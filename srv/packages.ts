/**
 * Resolves the packages of this repository (`@ecf/...`) from their sources under `packages/`,
 * wherever the package manager linked them or failed to. Loaded before the backend where the
 * platform builds it: `node --import ./srv/packages.ts ...`.
 *
 * On a developer machine the package manager links each package into `node_modules`, and Node.js
 * follows the link to the sources. The build of Cloud Foundry moves `node_modules` away after it
 * installed, and the links, which are relative, then point nowhere. Copies in `node_modules`
 * would not help either: Node.js does not run TypeScript from inside `node_modules`. So the
 * backend does not rely on the links: an import of a package of this repository goes to its
 * sources directly, by what the package's own `package.json` exports.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const packages = join(dirname(fileURLToPath(import.meta.url)), '..', 'packages');

/** What can be imported, by the name it is imported under, with the file it is. */
const sources = new Map<string, string>();
for (const folder of readdirSync(packages)) {
  let described: { name?: string; exports?: Record<string, string> | string };
  try {
    described = JSON.parse(readFileSync(join(packages, folder, 'package.json'), 'utf8'));
  } catch {
    continue;
  }
  const { name } = described;
  if (typeof name !== 'string') continue;
  const exported =
    typeof described.exports === 'string' ? { '.': described.exports } : described.exports;
  for (const [entry, file] of Object.entries(exported ?? {})) {
    if (typeof file !== 'string') continue;
    sources.set(
      entry === '.' ? name : `${name}/${entry.replace(/^\.\//, '')}`,
      pathToFileURL(join(packages, folder, file)).href,
    );
  }
}

registerHooks({
  resolve(specifier, context, nextResolve) {
    return nextResolve(sources.get(specifier) ?? specifier, context);
  },
});
