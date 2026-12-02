import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { resolve } from 'path';
import { monacoAssetsPlugin } from '../monaco-workers.js';
import { directBarrelImportsPlugin } from '../barrel-imports.js';
import { createFixtureNode, isFixtureScenario } from '../src/ui/marketplace/api/fixture-node.js';
import { FIXTURE_SCENARIOS } from '../src/ui/marketplace/api/fixtures.js';
import { fixtureApi } from '../src/ui/marketplace/api/fixture-server.js';

// The node UI on the fixture node: every /api request is answered from sample
// data in this process (src/ui/marketplace/api/fixture-server.ts). There is no
// proxy, no node's token and no read of ~/.dkg, so nothing reaches a node, a
// chain or the network, and the marketplace pages only simulate what they
// would send. Open /ui/?marketplace once to turn the section on.
//
//   pnpm --filter @origintrail-official/dkg-node-ui dev:ui:fixtures
//   FIXTURE_SCENARIO=starting pnpm --filter @origintrail-official/dkg-node-ui dev:ui:fixtures
const scenario = process.env.FIXTURE_SCENARIO ?? 'active';
if (!isFixtureScenario(scenario)) throw new Error(`FIXTURE_SCENARIO=${scenario} is not a fixture scenario`);

const node = createFixtureNode(scenario, { extras: true });

export default defineConfig({
  plugins: [
    react(),
    monacoAssetsPlugin(),
    directBarrelImportsPlugin(),
    {
      name: 'dkg-fixture-node',
      apply: 'serve',
      configureServer(server) {
        server.middlewares.use(fixtureApi(node, (line) => server.config.logger.info(line)));
      },
      transformIndexHtml(html) {
        const control = JSON.stringify({ scenario: node.scenario, scenarios: FIXTURE_SCENARIOS });
        return html.replace('</head>', `<script>window.__DKG_MARKETPLACE_FIXTURE__=true;window.__DKG_FIXTURE_NODE__=${control}</script></head>`);
      },
    },
  ],
  resolve: {
    alias: [{ find: /^three\/webgpu$/, replacement: resolve(__dirname, '../src/ui/lib/three-webgpu-stub.ts') }],
  },
  root: resolve(__dirname, '../src/ui'),
  base: '/ui/',
  server: { host: '127.0.0.1', port: 5180 },
});
