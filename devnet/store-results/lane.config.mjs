// lane.config.mjs: a package's own vitest config ($LANE_CONFIG) with the stores of the lane. $LANE_STORE=oxigraph leaves the stores as they are.
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { lanePlugin } from './lane-plugin.mjs';
// These tools lie outside the checkout, whose vitest and vite they use.
const vitest = createRequire(`${process.cwd()}/package.json`).resolve('vitest/package.json'), vite = dirname(createRequire(vitest).resolve('vite/package.json'));
const { loadConfigFromFile } = await import(`${vite}/dist/node/index.js`);
const file = resolve(process.env.LANE_CONFIG), { config: base } = await loadConfigFromFile({ command: 'serve', mode: 'test' }, file);
const test = base.test ?? {}, checkout = process.env.LANE_CHECKOUT, on = process.env.LANE_STORE !== 'oxigraph', control = process.env.LANE_CONTROL === '1';
const { coverage: _coverage, ...rest } = test, here = fileURLToPath(new URL('.', import.meta.url));
export default { ...base, root: process.cwd(), plugins: [...(on ? [lanePlugin(checkout)] : []), ...(base.plugins ?? [])],
  server: { ...base.server, fs: { strict: false } },
  test: { ...rest, pool: 'forks', isolate: true, allowOnly: false, passWithNoTests: true,
    testTimeout: Math.max(test.testTimeout ?? 5_000, 120_000), hookTimeout: Math.max(test.hookTimeout ?? 10_000, 120_000),
    // A config with a chain of its own shares it between its files: those run one after the other.
    maxWorkers: test.globalSetup?.length ? 1 : Number(process.env.LANE_WORKERS || 2),
    ...(on ? { setupFiles: [...[test.setupFiles ?? []].flat(), `${here}lane-setup.mjs`] } : {}),
    ...(control ? { include: [`${here}*.control.mjs`], exclude: [], globals: true, globalSetup: [], root: here } : {}),
    server: { ...test.server, deps: { ...test.server?.deps, inline: [/\/packages\/[^/]+\/(?:dist|src)\//, /lane-store/] } } } };
