// Runs single test files against the sources of THIS worktree's packages, not against their (linked, older) builds.
// From the worktree's root: one-test.sh packages/<p> npx --no-install vitest run --config <this file> test/x.test.ts
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
const packages = resolve(process.cwd(), '..');
const folders = new Map();
for (const dir of readdirSync(packages)) {
  const file = resolve(packages, dir, 'package.json');
  if (existsSync(file)) folders.set(JSON.parse(readFileSync(file, 'utf8')).name, resolve(packages, dir));
}
const DIRECT = new Set(['core', 'storage', 'chain', 'publisher', 'query', 'rdf-utils', 'random-sampling', 'http-utils', 'agent', 'epcis', 'marketplace'].map(d => resolve(packages, d)));
export default { root: process.cwd(),
  plugins: [{ name: 'worktree-sources', enforce: 'pre', resolveId(id, importer) {
    // `../../query/dist/x.js` from a test or a source file is the old build, too.
    if (id.startsWith('.') && importer && id.includes('/dist/')) {
      const file = resolve(dirname(importer), id).replace('/dist/', '/src/').replace(/\.js$/, '.ts');
      if (existsSync(file)) return file;
    }
    const m = /^(@origintrail-official\/[a-z-]+)(?:\/(?:dist\/)?(.+?)(?:\.js)?)?$/.exec(id);
    const folder = m && folders.get(m[1]);
    if (!folder || !DIRECT.has(folder)) return null;
    const file = `${folder}/src/${m[2] ?? 'index'}.ts`;
    return existsSync(file) ? file : null;
  } }],
  server: { fs: { strict: false } },
  test: { testTimeout: 60_000, hookTimeout: 60_000, maxWorkers: 1, globalSetup: [], pool: 'forks', include: ['test/**/*.test.ts', 'test-live/**/*.test.ts'],
    execArgv: ['--experimental-sqlite', '--no-warnings=ExperimentalWarning'] } };
