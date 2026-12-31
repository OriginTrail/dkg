/**
 * Mixed-version devnet interop.
 *
 * The rollout reality: a cluster runs MULTIPLE releases at once — cores upgraded
 * first, edges lagging one version "behind". The 2026-07-07 mainnet incident was
 * first (wrongly) blamed on exactly this, and every devnet lane before now ran a
 * single build, so cross-version behaviour was untested. This suite exercises
 * it: an older EDGE publishes through the newer CORES and confirms on-chain, a
 * current core reaches quorum in the mixed cluster, and each side then reads
 * what the other one published.
 *
 * Start a mixed-version devnet with the version-layout the harness now supports
 * (see scripts/devnet.sh `DEVNET_VERSION_LAYOUT`):
 *
 *   DEVNET_VERSION_LAYOUT="all:current,edges:prev" ./scripts/devnet.sh start 6
 *
 * `prev` resolves to the latest release tag — the version immediately preceding
 * the code under test on main (e.g. v10.0.3 while 10.0.4 is in development).
 * N-version layouts also work:
 *
 *   DEVNET_VERSION_LAYOUT="1-2:current,3-4:v10.0.3,5-6:v10.0.2" ./scripts/devnet.sh start 6
 *
 * On a devnet where every node runs the same build there is nothing to compare,
 * so the suite fails and says how to start a mixed one.
 *
 * Run: pnpm test:devnet:mixed-version
 *
 * For a release candidate whose package version still matches the previous
 * release, rebuild both checkouts and pin their source commits. The suite
 * then fails if any node reports an unexpected commit (or the devnet is
 * missing). The devnet writes full checkout metadata to the older worktree,
 * matching the full commit metadata in published packages:
 *
 *   pnpm build
 *   DEVNET_VERSION_REBUILD=1 \
 *   DEVNET_VERSION_LAYOUT="all:current,edges:v10.0.18" \
 *   ./scripts/devnet.sh start 6
 *
 *   DKG_EXPECTED_CORE_COMMIT="$(git rev-parse HEAD)" \
 *   DKG_EXPECTED_EDGE_COMMIT="$(git rev-parse 'v10.0.18^{commit}')" \
 *   pnpm test:devnet:mixed-version
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  detectDevnet,
  makeNquadsFile,
  normTerm,
  publishViaCli,
  queryNode,
  fetchRetry,
  CONTEXT_GRAPH,
  type DevnetNode,
  type DevnetState,
} from '../_bootstrap/harness.js';
import { differentBuilds, releaseLayoutFailures } from './release-layout.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const NODE_COUNT = Number(process.env.DEVNET_NODE_COUNT ?? 6);

interface NodeVersion {
  num: number;
  role: string;
  version: string;
  commit: string | null;
}

/** Parse `MAJOR.MINOR.PATCH`, or null if the string carries no semver — callers
 *  must handle null explicitly rather than silently comparing a 0.0.0 stand-in
 *  (otReviewAgent #1513: coercing an unknown version to 0.0.0 hides the very
 *  invariant the skew assertions depend on). */
function parseSemver(v: string): [number, number, number] | null {
  const m = /(\d+)\.(\d+)\.(\d+)/.exec(v);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

const KNOWN_ROLES = new Set(['core', 'edge']);

/** Standard semver compare over two ALREADY-PARSED versions. */
function cmpSemver(a: [number, number, number], b: [number, number, number]): number {
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return 0;
}

/** Raw /api/status — no magic fallbacks. Missing fields surface as empty
 *  strings so the reachability test can fail loudly on a malformed boundary
 *  instead of silently mislabeling a node's version/role. */
async function statusOf(node: DevnetNode): Promise<{ version: string; nodeRole: string; commit: string | null }> {
  const res = await fetchRetry(`http://127.0.0.1:${node.apiPort}/api/status`);
  const j = (await res.json()) as { version?: string; nodeRole?: string; commit?: string | null };
  return { version: j.version ?? '', nodeRole: j.nodeRole ?? '', commit: j.commit ?? null };
}

let devnet: DevnetState;
let versions: NodeVersion[] = [];

const buildOf = (v: NodeVersion) => `${v.version}@${v.commit ?? 'uncommitted'}`;
const cluster = () => versions.map((v) => `node${v.num}=${v.role}:${buildOf(v)}`).join(' ');

/** A core and an edge that run different builds: every check below needs both. */
function mixedPair(): { core: NodeVersion; edge: NodeVersion } {
  for (const core of versions.filter((v) => v.role === 'core')) {
    const edge = versions.find((v) => v.role === 'edge' && differentBuilds(v, core));
    if (edge) return { core, edge };
  }
  throw new Error(
    `no core and edge with different builds (${cluster() || 'no node'}); with equal versions both have to name their commit. ` +
      'Start with DEVNET_VERSION_LAYOUT="all:current,edges:prev" ./scripts/devnet.sh start 6.',
  );
}

/** Publishes on one node and waits until `reader`, which runs the other build, has it as verifiable memory. */
async function publishAndReadAcross(publisher: NodeVersion, reader: NodeVersion): Promise<void> {
  const value = `"${publisher.role} to ${reader.role} ${Date.now()}"`;
  const predicate = 'https://schema.org/name';
  const { path, subject } = makeNquadsFile(HERE, `mixed-${publisher.role}-pub`, CONTEXT_GRAPH, [
    { predicate, object: value },
  ]);
  // publishViaCli asserts a confirmed/finalized status + positive kaId itself.
  const result = await publishViaCli(devnet.nodes[publisher.num], CONTEXT_GRAPH, path);
  expect(result.kaId).toBeGreaterThan(0n);
  await expect.poll(
    async () => (await queryNode(
      devnet.nodes[reader.num],
      `SELECT ?o WHERE { <${subject}> <${predicate}> ?o }`,
      { contextGraphId: CONTEXT_GRAPH, view: 'verifiable-memory' },
    )).map((row) => normTerm(row.o)),
    {
      timeout: 180_000,
      interval: 3_000,
      message: `node${reader.num} (${buildOf(reader)}) reads what node${publisher.num} (${buildOf(publisher)}) published`,
    },
  ).toEqual([value]);
}

describe('mixed-version devnet interop', () => {
  beforeAll(async () => {
    const detected = await detectDevnet(NODE_COUNT);
    if (!detected) throw new Error('No devnet detected: start a mixed-version one, see the head of this file');
    devnet = detected;
    const nums = Object.keys(devnet.nodes).map(Number).sort((a, b) => a - b);
    versions = [];
    for (const num of nums) {
      const s = await statusOf(devnet.nodes[num]);
      versions.push({ num, role: s.nodeRole, version: s.version, commit: s.commit });
    }
    // eslint-disable-next-line no-console
    console.log(`[mixed-version] cluster: ${cluster()}`);
  }, 60_000);

  it('every node reports a version and a role', () => {
    expect(versions.length).toBeGreaterThan(0);
    // Fail loudly on a malformed status boundary rather than silently coercing:
    // the whole suite reasons over versions and core/edge roles, so every node
    // MUST report a parseable version and a known role (otReviewAgent #1513).
    const badVersion = versions.filter((v) => parseSemver(v.version) === null);
    expect(
      badVersion,
      `nodes with a missing/unparseable /api/status version: ${badVersion.map((v) => `node${v.num}="${v.version}"`).join(', ')}`,
    ).toEqual([]);
    const badRole = versions.filter((v) => !KNOWN_ROLES.has(v.role));
    expect(
      badRole,
      `nodes with an unexpected /api/status nodeRole (want core|edge): ${badRole.map((v) => `node${v.num}="${v.role}"`).join(', ')}`,
    ).toEqual([]);
  });

  it('has a core and an edge that run different builds', () => {
    // Release candidates can carry the version of the release before them: the commit then tells.
    expect(mixedPair).not.toThrow();
  });

  it('pins every node to the expected release build when release evidence is requested', () => {
    const coreCommit = process.env.DKG_EXPECTED_CORE_COMMIT;
    const edgeCommit = process.env.DKG_EXPECTED_EDGE_COMMIT;
    if (coreCommit === undefined && edgeCommit === undefined) return;
    const failures = releaseLayoutFailures(versions, {
      coreCommit: coreCommit ?? '',
      edgeCommit: edgeCommit ?? '',
    });
    expect(failures, failures.join('\n')).toEqual([]);
  });

  it('edges are NOT ahead of cores (rollout shape: edges lag the cores)', () => {
    // Parse up front; the reachability test above already guaranteed every node
    // has a parseable version, so a null here is a real invariant break, not a
    // silent 0.0.0.
    const parsed = (role: string) =>
      versions
        .filter((v) => v.role === role)
        .map((v) => {
          const p = parseSemver(v.version);
          if (!p) throw new Error(`node${v.num} has an unparseable version "${v.version}"`);
          return p;
        });
    const cores = parsed('core');
    const edges = parsed('edge');
    expect(cores.length, 'cores in the cluster').toBeGreaterThan(0);
    expect(edges.length, 'edges in the cluster').toBeGreaterThan(0);
    const minCore = [...cores].sort(cmpSemver)[0];
    const maxEdge = [...edges].sort(cmpSemver)[edges.length - 1];
    // Every edge <= every core (edges behind, or equal for a release candidate).
    expect(
      cmpSemver(maxEdge, minCore),
      `expected max edge version (${maxEdge.join('.')}) <= min core version (${minCore.join('.')})`,
    ).toBeLessThanOrEqual(0);
  });

  it('an EDGE publishes through the other build\'s cores, and a CORE of that build reads it', async () => {
    const { core, edge } = mixedPair();
    await publishAndReadAcross(edge, core);
  }, 300_000);

  it('a CORE publishes and reaches ACK quorum in the mixed cluster, and an EDGE of the other build reads it', async () => {
    const { core, edge } = mixedPair();
    await publishAndReadAcross(core, edge);
  }, 300_000);
});
