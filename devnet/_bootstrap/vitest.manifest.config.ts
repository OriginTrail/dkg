import { defineConfig } from 'vitest/config';
import { resolve } from 'node:path';

// Suite-manifest drift guard, plus the pure helper tests: the JSON-block parser, the SELECT
// answer reading (select-response.ts, and queryNode's unchanged reading of it), and the
// shared node-lifecycle helpers against temp dirs, child processes and a local stand-in
// API, and the helpers that single suites keep next to their automated.test.ts. NO live
// devnet and no build required, so it runs fast (CI-friendly), unlike the harness smoke
// test (vitest.config.ts).
const harnessJsonTest = resolve(import.meta.dirname, 'harness-json.test.ts').replace(/\\/g, '/');
const suiteManifestTest = resolve(import.meta.dirname, 'suite-manifest.test.ts').replace(/\\/g, '/');
// The request `queryNode` sends and the response shapes it decodes (fetch stubbed, no devnet).
const harnessQueryTest = resolve(import.meta.dirname, 'harness-query.test.ts').replace(/\\/g, '/');
const selectResponseTest = resolve(import.meta.dirname, 'select-response.test.ts').replace(/\\/g, '/');
const queryNodeTest = resolve(import.meta.dirname, 'query-node.test.ts').replace(/\\/g, '/');
const nodeLifecycleTests = ['ownership', 'readiness', 'shell'].map(suite =>
  resolve(import.meta.dirname, `node-lifecycle-${suite}.test.ts`).replace(/\\/g, '/'));
// devnet.sh's kept Oxigraph binary, against temp node homes (no node started).
const oxigraphCacheTest = resolve(import.meta.dirname, 'oxigraph-cache.test.ts').replace(/\\/g, '/');
// How the suites read logs, job records and answers: strings and temp files only.
const suiteHelperTests = [
  'public-cg-hash-subscription/{wire,daemon,flows,catchup-jobs}',
  'swm-host-store-durability/log-frames',
  'subscription-persist-restart/log-window',
  'openclaw-persist-turn/settle',
  'mixed-version/release-layout',
  'v10-rs-wallet-rotation/turns',
  'core-peers-features/share-arrivals',
  'absent-member/catch-up-answer',
  'shares-with-letters/letters-devnet',
  'answers-on-every-store/{questions,older-catch-up}',
].map(helper => resolve(import.meta.dirname, `../${helper}.test.ts`).replace(/\\/g, '/'));

export default defineConfig({
  test: {
    include: [suiteManifestTest, harnessJsonTest, harnessQueryTest, selectResponseTest, queryNodeTest, ...nodeLifecycleTests, resolve(import.meta.dirname, 'host-store-stats-evidence.test.ts'), oxigraphCacheTest, ...suiteHelperTests],
    globals: false,
    // Some of these tests start and stop real processes, which takes longer than Vitest's
    // five seconds on a busy machine.
    testTimeout: 30_000,
  },
});
