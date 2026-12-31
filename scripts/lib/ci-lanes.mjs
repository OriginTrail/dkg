import { AGENT_SHARD_POLICY } from '../ci/agent-shard-policy.mjs';
import { PRIMARY_LANE_JOBS } from './ci-delta.mjs';

const UNIT_PREREQUISITES = ['pnpm frozen install', 'built workspace dependencies'];
const SYSTEM_PREREQUISITES = ['built runtime packages', 'isolated local devnet'];

/** Explicit inventory semantics for every canonical and registered test lane. */
export const TEST_LANE_METADATA = Object.freeze({
  'chain-rpc-node26': { layer: 'transport regression', prerequisites: ['Node 26 (bundled undici 8)', 'pnpm frozen install', 'local TLS loopback'] },
  'tornado-core': { layer: 'unit/component', prerequisites: UNIT_PREREQUISITES },
  'tornado-publisher': { layer: 'unit/component', prerequisites: UNIT_PREREQUISITES },
  'tornado-agent': { layer: 'unit/component', prerequisites: UNIT_PREREQUISITES },
  'bura-cli': { layer: 'unit/component', prerequisites: UNIT_PREREQUISITES },
  'bura-blazegraph-arm64': { layer: 'container contract', prerequisites: ['Docker', 'native ARM64 runner'] },
  'bura-supporting': { layer: 'unit/component', prerequisites: UNIT_PREREQUISITES },
  'kosava-node-ui': { layer: 'unit/component', prerequisites: UNIT_PREREQUISITES },
  'kosava-node-ui-e2e': { layer: 'browser', prerequisites: [...SYSTEM_PREREQUISITES, 'Playwright Chromium'] },
  'kosava-supporting': { layer: 'unit/component', prerequisites: UNIT_PREREQUISITES },
  'kosava-hardhat-plugins': { layer: 'unit/component', prerequisites: UNIT_PREREQUISITES },
  'evm-integration': { layer: 'chain integration', prerequisites: ['Hardhat artifacts', 'free local port'] },
  solidity: { layer: 'chain integration', prerequisites: ['Hardhat artifacts', 'free local port'] },
  python: { layer: 'Python contract', prerequisites: ['Python 3', 'pytests/requirements.txt'] },
  browser: { layer: 'browser', prerequisites: [...SYSTEM_PREREQUISITES, 'Playwright Chromium'] },
  'browser-local': { layer: 'browser', prerequisites: [...SYSTEM_PREREQUISITES, 'Playwright Chromium'] },
  devnet: { layer: 'system', prerequisites: SYSTEM_PREREQUISITES },
  'tornado-blazegraph': { layer: 'system', prerequisites: ['built runtime packages', 'native Oxigraph binary', 'BLAZEGRAPH_TEST_URL'] },
  'inventory-windows': { layer: 'unit/component', prerequisites: ['pnpm frozen install', 'Git'] },
  archive: { layer: 'historical', prerequisites: [] },
  scripts: { layer: 'repository tooling', prerequisites: UNIT_PREREQUISITES },
  demo: { layer: 'system', prerequisites: SYSTEM_PREREQUISITES },
  'audit-tools': { layer: 'repository tooling', prerequisites: UNIT_PREREQUISITES },
  'recovery-tool': { layer: 'repository tooling', prerequisites: UNIT_PREREQUISITES },
  'prometheus-rules': { layer: 'monitoring rules', prerequisites: ['Prometheus promtool'] },
  'image-contract': { layer: 'container contract', prerequisites: ['Docker', 'native ARM64 runner'] },
  'shell-fixture': { layer: 'system fixture', prerequisites: SYSTEM_PREREQUISITES },
  observability: { layer: 'system', prerequisites: ['Prometheus', 'Grafana'] },
  'ccl-python-yaml': { layer: 'Python/YAML conformance', prerequisites: ['Python 3', 'PyYAML'] },
});

/** Vitest groups per controller lane. Lanes without groups run bespoke jobs
 * (live Blazegraph, arm64 image, browser E2E).
 * Agent subdivisions come from its existing timing/overhead policy, without a second count.
 */
const LANE_GROUPS = {
  tornado_core: [
    { id: 'core', packages: ['core', 'http-utils', 'rdf-utils', 'storage'], shards: 1, label: 'core + RDF + storage' },
    { id: 'chain', packages: ['chain'], shards: 3, runner: 'weighted' },
  ],
  tornado_publisher: [{ id: 'publisher', packages: ['publisher'], shards: 4, runner: 'vitest' }],
  tornado_agent: [{ id: 'agent', packages: ['agent'], shards: AGENT_SHARD_POLICY.descriptors.length, runner: 'agent' }],
  // Keep the expanded CLI inventory within the existing 15-minute job budget.
  bura_cli: [{ id: 'cli', packages: ['cli'], shards: 8, runner: 'weighted' }],
  bura_query: [{ id: 'query', packages: ['query'], shards: 1 }],
  kosava_node_ui: [{ id: 'node-ui', packages: ['node-ui', 'node-store'], shards: 1 }],
  kosava_supporting: [{
    id: 'supporting', shards: 1, concurrency: 3, maxWorkers: 2,
    packages: ['epcis', 'mcp-dkg', 'local-llm', 'network-sim', 'graph-viz', 'okf', 'kafka-source', 'marketplace', 'adapter-elizaos', 'adapter-hermes', 'adapter-openclaw', 'adapter-prime-agent'],
  }, { id: 'semantic-runtime', packages: ['semantic-runtime', 'graph-computer'], shards: 1, maxWorkers: 1 }],
  kosava_hardhat_plugins: [{ id: 'plugins', packages: ['random-sampling', 'kafka-plugin'], shards: 1 }],
};
for (const lane of Object.keys(LANE_GROUPS)) {
  if (!Object.hasOwn(PRIMARY_LANE_JOBS, lane)) throw new Error(`test groups reference unknown controller lane ${lane}`);
}

/** Executable candidate topology: consumed by Actions matrices, runners and receipt aggregation.
 * Lanes and their workflow jobs come only from the trusted controller's PRIMARY_LANE_JOBS (the
 * controller cannot import this module), and the controller still owns whether a lane may run.
 */
export const CI_LANE_TOPOLOGY = Object.fromEntries(Object.entries(PRIMARY_LANE_JOBS).map(([lane, job]) => [
  lane,
  LANE_GROUPS[lane] ? { job, groups: LANE_GROUPS[lane] } : { job },
]));

export function compileCiTopology(topology = CI_LANE_TOPOLOGY) {
  const jobs = {};
  const matrices = {};
  const packageCounts = {};
  for (const { job, groups } of Object.values(topology)) {
    if (!groups) continue;
    const rows = [];
    const packages = {};
    for (const group of groups) {
      if (!Number.isSafeInteger(group.shards) || group.shards < 1 || !group.packages?.length) throw new Error(`invalid CI group ${job}/${group.id}`);
      if (group.shards > 1 && (group.packages.length !== 1 || !['vitest', 'weighted', 'agent'].includes(group.runner))) throw new Error(`invalid sharded runner ${job}/${group.id}`);
      for (const name of group.packages) {
        if (Object.hasOwn(packageCounts, name)) throw new Error(`duplicate coverage package ${name}`);
        packages[name] = packageCounts[name] = group.shards;
      }
      for (let index = 0; index < group.shards; index++) rows.push({
        row: rows.length, suite: group.id, shard: group.shards === 1 ? 0 : index + 1, shards: group.shards,
        label: group.shards === 1 ? group.label ?? group.id : `${group.id} [${index + 1}/${group.shards}]`,
        sidecars: group.runner === 'agent' && AGENT_SHARD_POLICY.descriptors[index]?.reservedOverheadMs > 0,
        ...(group.runner === 'agent' ? {
          // The longest agent shards are planned at 12 to 14 minutes (2026-12), and a
          // slow hosted runner has taken about half as long again. The budget also has
          // to hold setup and the upload of the coverage receipt.
          timeoutMinutes: 20,
        } : {}),
      });
    }
    jobs[job] = packages;
    matrices[job] = { include: rows };
  }
  return { jobs, matrices, packageCounts };
}

const compiled = compileCiTopology();
export const COVERAGE_JOBS = compiled.jobs;
export const CI_MATRICES = compiled.matrices;
export const PACKAGE_SHARD_COUNTS = compiled.packageCounts;

export function ciJobRow(job, index = 0, topology = CI_LANE_TOPOLOGY) {
  const row = compileCiTopology(topology).matrices[job]?.include[index];
  if (!Number.isInteger(index) || !row) throw new Error(`unknown CI row ${job}/${index}`);
  const { groups } = Object.values(topology).find((entry) => entry.job === job);
  return { ...groups.find((group) => group.id === row.suite), ...row };
}
