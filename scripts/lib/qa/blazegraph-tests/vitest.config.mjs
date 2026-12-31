/**
 * A package's own Vitest config (`BLAZEGRAPH_TESTS_CONFIG`) with Blazegraph in place of the built-in store. With
 * `BLAZEGRAPH_TESTS_STORE=oxigraph` the store stays as it is. `run.mjs` starts Vitest with it in the package's folder.
 */
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import Report from './report.mjs';
import { blazegraphInPlaceOfOxigraph, packagesForTheseFiles } from './store-plugin.mjs';

const { BLAZEGRAPH_TESTS_CONFIG: CONFIG, BLAZEGRAPH_TESTS_STORE: STORE, BLAZEGRAPH_TESTS_WORKERS: WORKERS } = process.env;
const HERE = fileURLToPath(new URL('.', import.meta.url));
// The root has no Vitest: the package's own one also reads its config.
const vitest = createRequire(resolve('package.json')).resolve('vitest/package.json');
const vite = dirname(createRequire(vitest).resolve('vite/package.json'));
const { loadConfigFromFile } = await import(`${vite}/dist/node/index.js`);
const { config: own } = await loadConfigFromFile({ command: 'serve', mode: 'test' }, resolve(CONFIG));
const { coverage: _coverage, ...test } = own.test ?? {};
const replaced = STORE !== 'oxigraph';
const control = process.env.BLAZEGRAPH_TESTS_CONTROL === '1';

export default {
  ...own,
  root: process.cwd(),
  plugins: [packagesForTheseFiles(), ...(replaced ? [blazegraphInPlaceOfOxigraph()] : []), ...(own.plugins ?? [])],
  server: { ...own.server, fs: { strict: false } },
  test: {
    ...test,
    pool: 'forks',
    ...(replaced ? { execArgv: [...(test.execArgv ?? []), '--import', new URL('./node-own.mjs', import.meta.url).href] } : {}),
    isolate: true,
    allowOnly: false,
    passWithNoTests: true,
    reporters: [new Report()],
    testTimeout: Math.max(test.testTimeout ?? 0, 120_000),
    hookTimeout: Math.max(test.hookTimeout ?? 0, 120_000),
    // A config that starts a chain shares it between its files, so these run one after the other.
    maxWorkers: [test.globalSetup ?? []].flat().length ? 1 : Number(WORKERS || 2),
    ...(replaced ? { setupFiles: [...[test.setupFiles ?? []].flat(), `${HERE}setup.mjs`] } : {}),
    ...(control ? { root: HERE, include: ['*.control.mjs'], exclude: [], globalSetup: [] } : {}),
    // Vitest hands packages to Node as they are. Only what it loads itself passes through the plugin.
    server: { ...test.server, deps: { ...test.server?.deps, inline: [/\/packages\/[^/]+\/(?:dist|src)\//, /blazegraph-tests/] } },
  },
};
