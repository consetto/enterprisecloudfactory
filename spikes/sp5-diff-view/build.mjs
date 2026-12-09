// Builds the editor into files a page can load from its own origin.
import { readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { build } from 'esbuild';

const out = new URL('./webapp/editor/', import.meta.url).pathname;
rmSync(out, { recursive: true, force: true });
const common = {
  bundle: true,
  minify: true,
  format: 'esm',
  target: 'es2022',
  loader: { '.ttf': 'file' },
  logLevel: 'warning',
};
await build({ ...common, entryPoints: { editor: 'src/editor.js' }, outdir: out, splitting: true, chunkNames: 'part-[hash]', assetNames: '[name]' });
await build({ ...common, entryPoints: { 'editor.worker': 'src/worker.js' }, outdir: out });
if (process.argv.includes('--full')) {
  await build({ ...common, entryPoints: { full: 'src/full.js' }, outdir: `${out}../../full/`, splitting: true, chunkNames: 'part-[hash]', assetNames: '[name]' });
}

const sizes = (folder) =>
  readdirSync(folder).map((name) => {
    const bytes = readFileSync(folder + name);
    return { name, kb: Math.round(statSync(folder + name).size / 1024), gzipKb: Math.round(gzipSync(bytes).length / 1024) };
  });
const table = sizes(out);
console.table(table);
console.log('all files:', table.reduce((sum, file) => sum + file.kb, 0), 'kB,', table.reduce((sum, file) => sum + file.gzipKb, 0), 'kB compressed');
if (process.argv.includes('--full')) {
  const full = sizes(`${out}../../full/`);
  console.log('with everything:', full.reduce((sum, file) => sum + file.kb, 0), 'kB,', full.reduce((sum, file) => sum + file.gzipKb, 0), 'kB compressed, in', full.length, 'files');
}
