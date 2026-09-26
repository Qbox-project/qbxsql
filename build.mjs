import { build, context } from 'esbuild';
import { writeBundledLicenses } from './scripts/bundled-licenses.mjs';

const watch = process.argv.includes('--watch');
const options = {
  bundle: true,
  entryPoints: ['src/index.ts'],
  outfile: 'dist/index.js',
  platform: 'node',
  target: 'node22',
  format: 'cjs',
  sourcemap: true,
  keepNames: true,
  logLevel: 'info',
  metafile: true,
  plugins: [{
    name: 'bundled-licenses',
    setup(builder) {
      builder.onEnd(async (result) => {
        if (result.errors.length === 0) await writeBundledLicenses(result.metafile);
      });
    },
  }],
};

const workerOptions = {
  ...options,
  entryPoints: ['src/sqlite/worker.ts'],
  outfile: 'dist/sqlite-worker.cjs',
  plugins: [],
};

if (watch) {
  const contexts = await Promise.all([context(options), context(workerOptions)]);
  await Promise.all(contexts.map((buildContext) => buildContext.watch()));
  console.log('[qbxsql] watching for changes');
} else {
  await Promise.all([build(options), build(workerOptions)]);
}
