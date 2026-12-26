// Builds the UI into dist/: the TypeScript of the application as UI5 modules, its other files as
// they are, and the diff editor with its worker as modules the page loads from its own origin.
import {
  cpSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { transformAsync } from '@babel/core';
import { build } from 'esbuild';

const here = dirname(fileURLToPath(import.meta.url));
const source = join(here, 'webapp');
const out = join(here, 'dist');
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });

const files = (folder) =>
  readdirSync(folder).flatMap((name) => {
    const path = join(folder, name);
    return statSync(path).isDirectory() ? files(path) : [path];
  });

let modules = 0;
// What the component needs, in one file the page loads first: UI5 modules as functions, never
// as text, so that nothing has to be evaluated, and views, texts and the manifest as text.
const bundle = [];
const bundled = (name, code) => bundle.push(`${JSON.stringify(`ecf/ui/${name}`)}:${code}`);
for (const path of files(source)) {
  const target = join(out, relative(source, path));
  mkdirSync(dirname(target), { recursive: true });
  if (path.endsWith('.d.ts')) continue;
  const name = relative(source, path).replaceAll('\\', '/');
  if (!path.endsWith('.ts')) {
    cpSync(path, target);
    if (/\.(view|fragment)\.xml$|\.properties$|^manifest\.json$/.test(name)) {
      bundled(name, JSON.stringify(readFileSync(path, 'utf8')));
    } else if (name.endsWith('.js') && readFileSync(path, 'utf8').includes('sap.ui.define(')) {
      bundled(name, `function(){${readFileSync(path, 'utf8')}\n}`);
    }
    continue;
  }
  const result = await transformAsync(readFileSync(path, 'utf8'), {
    filename: path,
    babelrc: false,
    configFile: false,
    presets: [['babel-preset-transform-ui5', {}], '@babel/preset-typescript'],
    sourceMaps: false,
  });
  writeFileSync(target.replace(/\.ts$/, '.js'), `${result.code}\n`);
  // The frame of the page too: the page loads the bundle itself, before the frame starts, so
  // that the frame and what it needs come in one file and not one by one.
  bundled(name.replace(/\.ts$/, '.js'), `function(){${result.code}\n}`);
  modules += 1;
}
// The bundle names itself: UI5 asks for it when it creates the component, and finds it loaded.
bundled('Component-preload.js', 'function(){}');
writeFileSync(
  join(out, 'Component-preload.js'),
  `//@ui5-bundle ecf/ui/Component-preload.js\nsap.ui.require.preload({\n${bundle.join(',\n')}\n});\n`,
);

// The editor: only when the diff view is opened does the page load it.
const editor = {
  bundle: true,
  // The files of the editor, wherever the package manager put the package.
  alias: { 'monaco-esm': dirname(fileURLToPath(import.meta.resolve('monaco-editor'))) },
  minify: true,
  format: 'esm',
  target: 'es2022',
  loader: { '.ttf': 'file' },
  logLevel: 'warning',
};
await build({
  ...editor,
  entryPoints: { editor: join(here, 'editor/editor.js') },
  outdir: join(out, 'editor'),
  splitting: true,
  chunkNames: 'part-[hash]',
  assetNames: '[name]',
});
await build({
  ...editor,
  entryPoints: { 'editor.worker': join(here, 'editor/worker.js') },
  outdir: join(out, 'editor'),
});
// What shows a Markdown file as a page: loaded only when a person looks at one.
await build({
  ...editor,
  entryPoints: { markdown: join(here, 'editor/markdown.js') },
  outdir: join(out, 'editor'),
});
const size = files(join(out, 'editor')).reduce((sum, path) => sum + statSync(path).size, 0);
console.log(
  `ui: ${modules} modules, editor ${Math.round(size / 1024)} kB, in ${relative(process.cwd(), out)}`,
);
