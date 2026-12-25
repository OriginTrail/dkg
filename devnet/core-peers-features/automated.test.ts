/**
 * Core-peers features — devnet validation of the chain-driven VM
 * reconciliation effort (Phases B / C / D / E / F), and of shares to a Core that is stopped for a
 * moment.
 *
 * Confirms, against a live 6-node devnet (4 core + 2 edge), that the
 * "full Telegram on top of chain" stack is functional end-to-end:
 *
 *   Phase F — every node serves the `/api/replication/*` surface
 *             (summary / per-cg / timeline / cursors / events) backed by the
 *             V19 `replication_events` table. (Pure API/DB wiring check.)
 *
 *   Phase B + E — publishing a KA to a public CG drives the chain-driven VM
 *             reconciler: on a core, the per-CG contiguous watermark moves past
 *             where it stood before the publish, and telemetry for that very KA
 *             is stored and written to the daemon log (`chain-promote`).
 *
 *   Phase D (recording) — when a core signs a StorageACK for a PUBLIC CG it
 *             marks the CG `coreHosted` (cursor inspector Role = host) without
 *             subscribing to it. Checked on a graph of the suite's own: every
 *             node subscribes to `devnet-test` at each start, so that graph
 *             never shows a core that only hosts.
 *
 *   Phase D (fill-the-gap, headline) — a hosting core taken OFFLINE during a
 *             publish still hosts the graph after its restart, still without a
 *             subscription, learns the missed KA from chain and fills its own
 *             gap: a `core-fill` replication event and the exact text in that
 *             core's verifiable-memory. Then it proves that very KA on chain, in a
 *             proof period that began after the fill. (A private graph:
 *             scripts/devnet-test-rfc49-absent-core.sh.)
 *
 *   Phase C — the `sinceBatchId` delta-sync hint is an additive, unsigned,
 *             backward-compatible protocol field with no active production
 *             caller yet (the contiguous-watermark resolver is intentionally
 *             unwired). We assert only that a publish still reaches the other
 *             nodes that carry the graph — the responder/envelope behaviour is
 *             pinned by the agent unit tests (`sync-responder-cursor`,
 *             `sync-envelope-cursor`).
 *
 *   Shares — a Core that stands still while an Edge shares gets the share on a
 *             retry, and gets the next ones directly again.
 *
 * Preconditions:
 *   pnpm run build
 *   ./scripts/devnet.sh clean && ./scripts/devnet.sh start 6
 *
 * Run:
 *   pnpm test:devnet:core-peers-features
 *
 * Runtime: ~11-14 minutes (the fill-the-gap test stops + restarts a core and
 * waits a couple of reconcile sweeps; a kept share is offered again to a Core
 * that refused it after five minutes).
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { execFile, spawn } from 'node:child_process';
import { readFileSync, existsSync, writeFileSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import * as http from 'node:http';
import { ethers } from 'ethers';
import { readNodeConfig, runKaPublishLifecycle, subscribeToGraph, waitFor, type DevnetNode } from '../_bootstrap/harness';
import { expectPublishedValues } from '../_bootstrap/published-values';
import * as lifecycle from '../_bootstrap/node-lifecycle';
import * as busy from './busy-core';

// ───────────────────────────── constants ─────────────────────────────────
const REPO_ROOT = resolve(__dirname, '../..');
const DEVNET_DIR = join(REPO_ROOT, '.devnet');
/** RPC is read from node1's config (devnet.sh wires it from HARDHAT_PORT), so a
 *  non-default Hardhat port works without editing the test. `DEVNET_RPC` wins. */
function detectRpc(): string {
  return process.env.DEVNET_RPC || lifecycle.rpcUrlFromNode1Config(DEVNET_DIR);
}
const RPC = detectRpc();
const CONTEXT_GRAPH = 'devnet-test';
const NAME = 'https://schema.org/name';
const CORE_NODES = [1, 2, 3, 4];


// ───────────────────────────── node harness ──────────────────────────────
function api(node: DevnetNode): string {
  return `http://127.0.0.1:${node.apiPort}`;
}

// Node lifecycle (PID files, liveness, restart, readiness) is shared with the
// other suites that kill or restart a node: see ../_bootstrap/node-lifecycle.ts.
// This suite's own choices: the Hardhat port for `restart-node` comes from `RPC`
// (which honours DEVNET_RPC), and readiness is probed with the node's bearer
// token, no request timeout, every 2 s.
const PATHS: lifecycle.DevnetPaths = { repoRoot: REPO_ROOT, devnetDir: DEVNET_DIR };
const pidAlive = lifecycle.pidAlive;
const clearDeadNodePidFiles = (num: number): void => lifecycle.clearDeadNodePidFiles(PATHS, num);

// ───────────────────────────── HTTP helpers ──────────────────────────────
function request(
  method: 'GET' | 'POST',
  url: string,
  token: string,
  body?: unknown,
): Promise<{ status: number; body: any }> {
  return new Promise((resolveP, rejectP) => {
    const u = new URL(url);
    const data = body ? JSON.stringify(body) : '';
    const req = http.request(
      {
        host: u.hostname,
        port: u.port,
        method,
        path: u.pathname + u.search,
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
          ...(data ? { 'Content-Length': Buffer.byteLength(data) } : {}),
        },
      },
      (res) => {
        let buf = '';
        res.on('data', (c) => (buf += c));
        res.on('end', () => {
          try {
            resolveP({ status: res.statusCode ?? 0, body: JSON.parse(buf) });
          } catch {
            resolveP({ status: res.statusCode ?? 0, body: buf });
          }
        });
      },
    );
    req.on('error', rejectP);
    if (data) req.write(data);
    req.end();
  });
}

const getJson = (node: DevnetNode, path: string) => request('GET', api(node) + path, node.authToken);
const postJson = (node: DevnetNode, path: string, body: unknown) =>
  request('POST', api(node) + path, node.authToken, body);

const nodeReachable = (node: DevnetNode): Promise<boolean> =>
  lifecycle.nodeReachable(node.apiPort, { authToken: node.authToken });

const waitForPidsGone = lifecycle.waitForPidsGone;

// Verified stop (every live PID-file entry must be a daemon of this checkout; SIGTERM, then SIGKILL
// after 10 s, then the dead PID files are removed): shared with `restartNodeAndWait`.

const restartNodeAndWait = (num: number, node: DevnetNode, label: string, timeoutMs: number): Promise<void> =>
  lifecycle.restartNodeAndWait(PATHS, {
    num,
    apiPort: node.apiPort,
    rpcUrl: RPC,
    label,
    timeoutMs,
    pollIntervalMs: 2_000,
    probe: { authToken: node.authToken },
  });

async function restoreNodeIfDown(num: number, node: DevnetNode, label: string, timeoutMs: number): Promise<void> {
  if (await nodeReachable(node)) return;
  await restartNodeAndWait(num, node, label, timeoutMs);
}

// ───────────────────────────── publish helpers ───────────────────────────
function runDkgCli(node: DevnetNode, args: string[], timeoutMs = 120_000): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolveResult, rejectResult) => {
    const child = spawn(process.execPath, [join(REPO_ROOT, 'packages/cli/dist/cli.js'), ...args], {
      cwd: REPO_ROOT,
      env: { ...process.env, DKG_NO_BLUE_GREEN: '1', DKG_HOME: node.home, DKG_API_PORT: String(node.apiPort) },
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      rejectResult(new Error(`dkg CLI timeout after ${timeoutMs}ms: ${args.join(' ')}`));
    }, timeoutMs);
    child.stdout?.on('data', (d) => (stdout += d.toString()));
    child.stderr?.on('data', (d) => (stderr += d.toString()));
    child.on('close', (code) => {
      clearTimeout(timer);
      resolveResult({ code: code ?? -1, stdout, stderr });
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      rejectResult(err);
    });
  });
}

/** Write a unique nquads file and return its path + the subject we can later look for in VM. */
function makeWitnessFile(name: string, contextGraphId: string, extraStatements = 0): { path: string; subject: string; literal: string } {
  const dir = join(__dirname, 'turns');
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  const ts = Date.now().toString(36);
  const subject = `urn:test:core-peers:${name}:${ts}`;
  const literal = `core-peers ${name} ${ts}`;
  const path = join(dir, `${name}-${ts}.nq`);
  const g = `did:dkg:context-graph:${contextGraphId}`;
  writeFileSync(
    path,
    `<${subject}> <${NAME}> "${literal}" <${g}> .\n` +
      `<${subject}> <https://schema.org/description> "core-peers feature devnet" <${g}> .\n` +
      Array.from({ length: extraStatements }, (_, i) =>
        `<${subject}> <https://schema.org/text> "part ${i} ${'payload '.repeat(40)}" <${g}> .\n`).join(''),
  );
  return { path, subject, literal };
}

let publishSeq = 0;

async function publishFromCore(node: DevnetNode, name: string, contextGraphId = CONTEXT_GRAPH, extraStatements = 0): Promise<{ subject: string; literal: string; kaId?: string; status: string }> {
  const witness = makeWitnessFile(name, contextGraphId, extraStatements);
  // #1410 replaced the one-shot `dkg publish <cg> --file` with the KA
  // lifecycle CLI (`ka create --share` then `ka publish`) — argument arrays +
  // Status:/KA ID: stdout parsing live in the shared runKaPublishLifecycle
  // (../_bootstrap/harness), which returns status lowercased; this suite keeps
  // its own CLI spawn (120s timeout).
  const result = await runKaPublishLifecycle((args) => runDkgCli(node, args), {
    kaName: `cpf-pub-${Date.now().toString(36)}-${++publishSeq}`,
    contextGraphId,
    inputFile: witness.path,
  });
  const status = result.status;
  const kaId = result.kaId !== undefined ? String(result.kaId) : undefined;
  // Greedy publish-outcome gate: exit 0 is not proof of a real publish. Pin a
  // known success status and a positive kaId so a failed/'unknown' status or a
  // missing "KA ID:" line fails here instead of passing as a green publish.
  const publishOk = ['confirmed', 'finalized'];
  expect(
    publishOk,
    `publish status="${status}", expected one of ${publishOk.join('/')}\n${result.raw}`,
  ).toContain(status);
  expect(
    BigInt(kaId ?? '0'),
    `publish surfaced no positive "KA ID:" (kaId="${kaId}")\n${result.raw}`,
  ).toBeGreaterThan(0n);
  return { subject: witness.subject, literal: witness.literal, kaId, status };
}

async function ensureIdentity(node: DevnetNode): Promise<void> {
  const st = await getJson(node, '/api/status');
  if (st.status === 200 && BigInt(st.body?.identityId ?? '0') > 0n) return;
  await postJson(node, '/api/identity/ensure', {});
  await waitFor(`node${node.num} identity`, 30_000, 1_000, async () => {
    const s = await getJson(node, '/api/status');
    return s.status === 200 && BigInt(s.body?.identityId ?? '0') > 0n ? true : null;
  });
}

const daemonLog = (num: number): Buffer => {
  const logf = join(DEVNET_DIR, `node${num}`, 'daemon.log');
  return existsSync(logf) ? readFileSync(logf) : Buffer.alloc(0);
};

/** The node's stored cursor for the graph, if it has one. */
async function cursorOf(node: DevnetNode, contextGraphId: string): Promise<any | undefined> {
  const cursors = await getJson(node, '/api/replication/cursors');
  if (cursors.status !== 200) return undefined;
  return (cursors.body.cursors as any[]).find((c) => c.context_graph_id === contextGraphId);
}

/** The node's replication events of the graph since `since` (ms). */
async function eventsSince(node: DevnetNode, contextGraphId: string, since: number): Promise<any[]> {
  const events = await getJson(node, `/api/replication/events?cg=${encodeURIComponent(contextGraphId)}&limit=200`);
  return events.status === 200 ? (events.body.events as any[]).filter((e) => e.ts >= since) : [];
}

/**
 * Runs a function of scripts/devnet-proof-helpers.sh, which reads the cores' proof journals and
 * the receipts of their proofs. Its answer is JSON; when it fails, the error carries what it saw last.
 */
const proofHelper = (...command: string[]): Promise<string> => new Promise((resolveP, rejectP) => {
  execFile('bash', ['-c', '. scripts/devnet-publish-helpers.sh; . scripts/devnet-proof-helpers.sh; "$@"', 'proofs', ...command], {
    cwd: REPO_ROOT,
    env: { ...process.env, DEVNET_DIR, HARDHAT_PORT: new URL(RPC).port,
      CONTRACTS_JSON: join(REPO_ROOT, 'packages/evm-module/deployments/localhost_contracts.json') },
  }, (error, stdout, stderr) => (error
    ? rejectP(new Error(`${command[0]} ended with ${error.code ?? error.signal}: ${stdout.trim()}\n${stderr.trim()}`))
    : resolveP(stdout.trim())));
});

// ───────────────────────────── fixtures ──────────────────────────────────
let nodes: Record<number, DevnetNode>;

beforeAll(async () => {
  if (!existsSync(DEVNET_DIR)) {
    throw new Error(`${DEVNET_DIR} missing — run \`./scripts/devnet.sh clean && ./scripts/devnet.sh start 6\` first.`);
  }
  // Hardhat must be reachable.
  const provider = new ethers.JsonRpcProvider(RPC, { chainId: 31337, name: 'localhost' });
  const chainId = await provider.send('eth_chainId', []);
  expect(chainId, 'devnet hardhat not reachable on :8545').toBeTruthy();

  nodes = {};
  for (let i = 1; i <= 6; i++) nodes[i] = readNodeConfig(i);

  // Cores need an on-chain identity to publish + sign ACKs.
  for (const n of CORE_NODES) await ensureIdentity(nodes[n]!);
}, 180_000);

// ─────────────────── 1. Phase F — replication API surface ─────────────────
describe('Phase F — /api/replication surface is served by every node', () => {
  it('summary / per-cg / timeline / cursors respond well-formed on all cores + an edge', async () => {
    for (const n of [...CORE_NODES, 5]) {
      const node = nodes[n]!;

      const summary = await getJson(node, '/api/replication/summary?periodMs=86400000');
      expect(summary.status, `node${n} summary: ${JSON.stringify(summary.body)}`).toBe(200);
      expect(summary.body).toHaveProperty('counts');
      expect(summary.body).toHaveProperty('promotes');
      expect(summary.body).toHaveProperty('successRate'); // null or number
      expect(typeof summary.body.totalEvents).toBe('number');

      const perCg = await getJson(node, '/api/replication/per-cg?periodMs=86400000');
      expect(perCg.status).toBe(200);
      expect(Array.isArray(perCg.body.rows)).toBe(true);

      const timeline = await getJson(node, '/api/replication/timeline?periodMs=86400000&bucketMs=3600000');
      expect(timeline.status).toBe(200);
      expect(Array.isArray(timeline.body.buckets)).toBe(true);

      const cursors = await getJson(node, '/api/replication/cursors');
      expect(cursors.status).toBe(200);
      expect(Array.isArray(cursors.body.cursors)).toBe(true);
    }
  }, 60_000);

  it('events endpoint requires a cg param (400) and returns an array when given one', async () => {
    const node = nodes[1]!;
    const missing = await getJson(node, '/api/replication/events');
    expect(missing.status).toBe(400);
    const ok = await getJson(node, `/api/replication/events?cg=${encodeURIComponent(CONTEXT_GRAPH)}&limit=10`);
    expect(ok.status).toBe(200);
    expect(Array.isArray(ok.body.events)).toBe(true);
  }, 30_000);
});

// ────────── 2. Phase B + E — reconciler runs, watermark + telemetry ─────────
describe('Phase B + E — chain-driven VM reconciliation + structured telemetry', () => {
  it('a public publish advances a per-CG watermark and emits chain-promote telemetry on a core', async () => {
    // Where each core stands before the publish. The nodes have reconciled this graph
    // since they started, so only what comes after this point is about our publish.
    const before = new Map<number, { ordinal: number; logBytes: number }>();
    for (const n of CORE_NODES) {
      const row = await cursorOf(nodes[n]!, CONTEXT_GRAPH);
      before.set(n, { ordinal: row?.last_reconciled_ordinal ?? 0, logBytes: daemonLog(n).length });
    }
    const since = Date.now();

    // Publish from a core so the KA is registered on-chain under CONTEXT_GRAPH.
    const pub = await publishFromCore(nodes[1]!, 'reconcile');
    expect(pub.status, `publish status=${pub.status}`).toBe('confirmed');

    // The reconcile sweep (periodic, plus the live KACG nudge) runs on the cores, takes the
    // published KA in and moves the contiguous watermark. Succeed on the first core that shows both.
    const seen: Record<string, string> = {};
    const hit = await waitFor(
      'a core whose watermark moved and that recorded the published KA',
      240_000,
      4_000,
      async () => {
        for (const n of CORE_NODES) {
          const ordinal = (await cursorOf(nodes[n]!, CONTEXT_GRAPH))?.last_reconciled_ordinal ?? 0;
          const actions = (await eventsSince(nodes[n]!, CONTEXT_GRAPH, since))
            .filter((e) => String(e.ka_id) === pub.kaId).map((e) => e.action);
          seen[`node${n}`] = `watermark ${before.get(n)!.ordinal} -> ${ordinal}, events ${actions.join('/') || 'none'}`;
          if (ordinal > before.get(n)!.ordinal && actions.length > 0) return { node: n };
        }
        return null;
      },
    ).catch((err: Error) => { throw new Error(`${err.message}; last seen: ${JSON.stringify(seen)}`); });

    // Phase E grep surface: the daemon log names the same KA in a structured chain-promote line.
    const log = daemonLog(hit.node);
    const { logBytes } = before.get(hit.node)!;
    // A log shorter than before was rotated meanwhile: then all of it is newer.
    expect(
      log.subarray(log.length >= logBytes ? logBytes : 0).toString('utf8'),
      `node${hit.node} daemon.log has no 'chain-promote' line for ka=${pub.kaId}`,
    ).toMatch(new RegExp(`chain-promote action=\\S+ [^\\n]*\\bka=${pub.kaId}\\b`));
  }, 400_000);
});

// ────────────────── 3. Phase D — core-hosted recording + fill ──────────────
describe('Phase D — Cores host public CGs and fill their own gaps', () => {
  let hostedGraph = '';
  let victim = 0;
  let filledKa = '';

  /** The graph's cursor on a core that hosts it and does not subscribe to it. */
  const hostOnly = (row: any): boolean => row?.core_hosted === 1 && row.subscribed === 0;

  it('a core that signs for a public CG hosts it without subscribing', async () => {
    const node = nodes[1]!;
    const created = await runDkgCli(node, ['context-graph', 'create', `core-peers-${Date.now().toString(36)}`,
      '--name', 'Core peers devnet', '--description', 'A graph that the other cores host and never subscribe to']);
    expect(created.code, `context-graph create:\n${created.stdout}\n${created.stderr}`).toBe(0);
    hostedGraph = /^\s*ID:\s+(.+)$/m.exec(created.stdout)?.[1]?.trim() ?? '';
    expect(hostedGraph, `no context graph ID in:\n${created.stdout}`).toBeTruthy();
    const registered = await runDkgCli(node, ['context-graph', 'register', hostedGraph], 240_000);
    expect(registered.code, `context-graph register:\n${registered.stdout}\n${registered.stderr}`).toBe(0);

    // The publish needs the signatures of two other cores, and signing makes them hosts.
    // core_hosted is only ever set for PUBLIC CGs, so this is also the public-detection proof.
    const pub = await publishFromCore(node, 'hosted', hostedGraph);
    expect(pub.status).toBe('confirmed');
    let seen: unknown;
    victim = await waitFor(`a core that hosts ${hostedGraph} without a subscription`, 90_000, 2_000, async () => {
      const rows = await Promise.all([2, 3, 4].map(async (n) => ({ n, row: await cursorOf(nodes[n]!, hostedGraph) })));
      seen = rows.map(({ n, row }) => ({ n, core_hosted: row?.core_hosted, subscribed: row?.subscribed }));
      return rows.find(({ row }) => hostOnly(row))?.n ?? null;
    }).catch((err: Error) => { throw new Error(`${err.message}; last seen: ${JSON.stringify(seen)}`); });
    // It holds what it signed for, so after the next test only the missed KA is new to it.
    await expectPublishedValues([nodes[victim]!], { contextGraphId: hostedGraph, subject: pub.subject, predicate: NAME }, [pub.literal]);
  }, 600_000);

  it('a hosting core that was offline during a publish still hosts after its restart and fills its gap from chain (core-fill)', async () => {
    if (!victim) throw new Error('NOT RUN: no hosting core from the test before');
    const victimNode = nodes[victim]!;

    // 1. Take the victim core OFFLINE. Kill the real worker (daemon.pid) and the
    //    supervisor that would respawn it (devnet.pid), after checking that every
    //    live PID in the files is a daemon of this checkout.
    const pids = lifecycle.sigkillNodeProcesses(PATHS, victim);
    expect(pids.length, `node${victim} has no live process in its PID files`).toBeGreaterThan(0);
    await waitFor(`node${victim} offline`, 45_000, 1_000, async () =>
      (await nodeReachable(victimNode)) ? null : true,
    );
    const killedPidsGone = await waitForPidsGone(`node${victim} killed worker pids exited`, pids, 15_000);
    expect(killedPidsGone, `node${victim} pids still alive after SIGKILL: ${pids.filter(pidAlive).join(',')}`).toBe(true);
    // Stale pid files now hold dead PIDs — clear only those verified-dead
    // entries so `restart-node` can't signal a recycled PID.
    clearDeadNodePidFiles(victim);

    // HYGIENE (found in the 10.0.4 battle-test): wrap the rest so the victim
    // core is ALWAYS restored. On a minSig devnet, taking one core offline can
    // drop the publish below ACK quorum → the step-2 assertion throws → the
    // restart is skipped → the victim stays dead → EVERY subsequent devnet
    // suite fails for lack of quorum. The finally below closes that.
    try {
      // 2. Publish a fresh KA to the CG from node1 while the victim is down.
      //    About 64 KB, for the proof in the next test: see there.
      const pub = await publishFromCore(nodes[1]!, 'gap', hostedGraph, 160);
      expect(pub.status).toBe('confirmed');

      // 3. Bring the victim back online. Nothing is published from here on, so no new
      //    signature can make it a host again: what it says now is what it had stored.
      const restartedAt = Date.now();
      await restartNodeAndWait(victim, victimNode, `node${victim} back online`, 90_000);
      const row = await cursorOf(victimNode, hostedGraph);
      expect(hostOnly(row), `node${victim} should still host ${hostedGraph} without a subscription: ${JSON.stringify(row)}`).toBe(true);

      // 4. It fills the gap FROM CHAIN. Without a subscription only the host path can do
      //    that, and only that path records `core-fill`. The missed KA is named by its own
      //    `fetch` or `promote` event; `already` would mean that it had a copy before.
      let seen: string[] = [];
      await waitFor(`node${victim} records the fill of ka=${pub.kaId}`, 240_000, 4_000, async () => {
        const events = await eventsSince(victimNode, hostedGraph, restartedAt);
        seen = events.map((e) => `${e.action}${e.ka_id ? ` ka=${e.ka_id}` : ''}`);
        const named = events.some((e) => String(e.ka_id) === pub.kaId && (e.action === 'fetch' || e.action === 'promote'));
        return named && events.some((e) => e.action === 'core-fill' && e.reconciled > 0) ? true : null;
      }).catch((err: Error) => { throw new Error(`${err.message}; events since the restart: ${seen.join(', ') || 'none'}`); });
      await expectPublishedValues([victimNode], { contextGraphId: hostedGraph, subject: pub.subject, predicate: NAME }, [pub.literal]);
      expect(hostOnly(await cursorOf(victimNode, hostedGraph)), `node${victim} subscribed meanwhile, so the fill proves nothing about hosting`).toBe(true);
      filledKa = pub.kaId!;
    } finally {
      // Always bring the victim back, even if the publish or gap-fill threw.
      // Idempotent: no-op when the in-test restart above already succeeded.
      try {
        await restoreNodeIfDown(victim, victimNode, `node${victim} restored (cleanup)`, 120_000);
      } catch (cleanupErr) {
        console.warn(`Phase D cleanup: failed to restore node${victim}: ${(cleanupErr as Error).message}`);
      }
    }
  }, 600_000);

  it('that core then proves the asset it had missed', async () => {
    if (!filledKa) throw new Error('NOT RUN: the core did not fill its gap in the test before');
    // The contract draws a graph by its value, which follows the size of its assets, and then any
    // asset of that graph. This graph has two assets and is much larger than what other suites
    // publish, so on a network of its own this core is asked about the missed one in almost every
    // second period: 20 periods without it are less than one run in 100,000.
    const baseline = await proofHelper('devnet_proof_baseline', String(victim));
    const seen = JSON.parse(await proofHelper('devnet_wait_for_proofs', baseline, filledKa, 'any-core', '20'));
    expect(seen.asset, `proofs of node${victim}: ${JSON.stringify(seen)}`).toMatchObject({ core: String(victim), kaId: filledKa });
  }, 600_000);
});

// ───────────────────── 4. Phase C — no catch-up regression ─────────────────
describe('Phase C — sinceBatchId is additive; normal sync is unaffected', () => {
  it('a fresh core publish confirms and reaches another core and an edge with its exact text', async () => {
    // Phase C adds an OPTIONAL unsigned hint with no active production caller
    // yet; its responder/envelope behaviour is unit-pinned. Here we only
    // confirm that a publish still arrives where the graph is carried.
    const pub = await publishFromCore(nodes[1]!, 'phasec');
    expect(pub.status).toBe('confirmed');
    await expectPublishedValues([nodes[2]!, nodes[5]!], { contextGraphId: CONTEXT_GRAPH, subject: pub.subject, predicate: NAME }, [pub.literal]);
  }, 400_000);
});

// ───────────── 5. Shares — a Core that is stopped for a moment ─────────────
/**
 * Core 3 stands still while an Edge shares, gets the share on a retry, and gets
 * the next ones at once again. A share takes this way only where the author is an
 * Edge, the graph is public, the share goes into a sub-graph (the root's content
 * travels in the author's catalog) and no Core subscribes to the graph or follows
 * it at the author's node: then it goes straight to the connected Cores, `cores=4`
 * in the author's log. A share by a Core never does. Each scene checks that it is
 * on this way, and says NOT RUN when it is not.
 *
 * The times, from the code:
 *  - one direct send ends after 15 s (SWM_SUBSTRATE_FANOUT_TIMEOUT_MS). The stop
 *    lasts until the author has logged that, about 16 s. A connection is given up
 *    only when a ping stays without an answer for 20 s, so it outlives the stop.
 *  - the author's queue repeats a send that timed out after 5 s, at its next pass
 *    (every 30 s): 50 s after the share at the latest. The watch for missing
 *    acknowledgements sends it again 30 to 35 s after the share.
 *  - a share that no Core confirmed is kept for 30 min and offered every 30 s. A
 *    Core that refuses it is asked again after 5 min
 *    (OWED_PUBLIC_SHARE_REFUSAL_HOLD_MS), and it is signed again once it is 4 min
 *    old, as nobody takes a share that was signed more than 5 min ago
 *    (GOSSIP_ENVELOPE_FRESHNESS_MS).
 *  - a Core that refuses a share gets none of that graph's next shares for 10 min,
 *    unless it took one in the 10 min before (SHARE_HOLDER_ACCEPT_TTL_MS).
 */
describe('Shares — a Core that is stopped for a moment', () => {
  const STOPPED = 3;
  /** Below the earliest repeat, 20 s after a share: what arrives by then came with the first send. */
  const DIRECT_MS = 15_000;
  const RETRY_MS = 90_000;
  const REFUSAL_HOLD_MS = 5 * 60_000;
  const cores = (): DevnetNode[] => CORE_NODES.map((n) => nodes[n]!);
  let kept: { owner: busy.Author; sent: busy.Share } | undefined;

  it('a share that no Core confirmed is kept', async () => {
    const owner = await busy.identify(nodes[5]!);
    const graph = await busy.createPublicGraph(owner, 'kept');
    const asset = await busy.draft(owner, { contextGraphId: graph, subGraphName: busy.SUB_GRAPH }, 'kept');
    const root = await busy.draft(owner, { contextGraphId: graph }, 'kept-root');
    const before = await busy.openRepeats(owner);

    // Nothing is published into the graph yet, so no Core hosts it: three refuse the share, the stopped one says nothing.
    const { sent, first } = await busy.whileStopped(nodes[STOPPED]!, async () => {
      const made = await busy.share(owner, asset);
      return { sent: made, first: await busy.fanOutOf(owner, made) };
    });
    if (first.enumerated !== 0 || first.followers !== 0 || first.cores !== 4 || first.rejected !== 3 || first.unanswered !== 1) {
      throw busy.notRun(`three Cores should have refused the share and one not answered: ${first.line}`);
    }
    // publicShareFallbackAfterFanout (packages/agent/src/swm/public-share-fallback-delivery.ts) keeps it as `unconfirmed`.
    // When only a share that every Core refused was kept, nothing kept this one.
    const keptLine = await waitFor('the author keeps the share', 10_000, 200, async () =>
      busy.linesSince(5, sent.marks).find((line) => line.includes(`op=${sent.op} `) && line.includes('; kept for ')) ?? null,
    ).catch(() => '');
    expect(keptLine, `node5 does not keep a share that one Core never answered: ${first.line}`).not.toBe('');
    const keptAt = Date.now();

    // Every repeat of the first send has to end before a Core hosts the graph. Else it would bring the share, kept or not.
    let seen = '';
    await waitFor('the first repeats of the share are over', 150_000, 1_000, async () => {
      const now = await busy.openRepeats(owner);
      const refused = busy.refusals(STOPPED, owner, sent);
      seen = `${JSON.stringify(now)}, before the share ${JSON.stringify(before)}, refused by node${STOPPED} ${refused} times`;
      // 45 s: the first offer of the kept share comes after 30 s, and its refusal starts the five minutes.
      return Date.now() - keptAt > 45_000 && refused >= 2 && now.queued <= before.queued
        && now.watched <= before.watched && now.givenUp > before.givenUp ? true : null;
    }).catch((err: Error) => { throw busy.notRun(`${err.message}; last seen: ${seen}`); });

    // A publish into the root makes the Cores hosts. It carries nothing of the sub-graph. A Core becomes a host
    // when it signs the confirmation, so the Core that was stopped is among those that confirm.
    await busy.share(owner, root);
    await busy.publish(owner, root);
    await busy.untilHosted([nodes[STOPPED]!], graph);
    if (busy.appliedAt(STOPPED, owner, sent) !== null) throw busy.notRun(`node${STOPPED} has the share already, by one of the first repeats`);
    kept = { owner, sent };
  }, 480_000);

  // This takes about two of the five minutes until the kept share is offered to node 3 again.
  it('a Core that takes a share on a retry gets the next ones directly, also after it refused one', async () => {
    const owner = await busy.identify(nodes[5]!);
    const author = await busy.identify(nodes[6]!);
    const beforePublish = busy.markLogs();
    const graph = await busy.createPublicGraph(owner, 'retried');
    const root = await busy.draft(owner, { contextGraphId: graph }, 'retried-root');
    await busy.share(owner, root);
    await busy.publish(owner, root);
    await busy.untilHosted(cores(), graph);
    // A Core that starts to host a graph asks its connected peers once for the graph's catalog, and follows the
    // graph from then on at each peer that has it. Node 6 joins after that, so no Core follows the graph there.
    const coreTails = await Promise.all(cores().map(async (core) => (await busy.identify(core)).peerId.slice(-8)));
    await waitFor('every Core has asked for the catalog', 90_000, 500, async () => {
      const log = busy.linesSince(5, beforePublish);
      return coreTails.every((tail) => log.some((line) => line.includes('RFC-64 catalog head(s) to ') && line.includes(tail))) ? true : null;
    }).catch((err: Error) => { throw busy.notRun(err.message); });
    const subscribed = await subscribeToGraph(author, graph);
    expect(subscribed.status, `node6 subscribes: ${JSON.stringify(subscribed.json)}`).toBe(200);
    await expectPublishedValues([author], { contextGraphId: graph, subject: root.subject, predicate: busy.VALUE }, [root.value]);
    await busy.createSubGraph(author, graph);

    const place = { contextGraphId: graph, subGraphName: busy.SUB_GRAPH };
    const asset = await busy.draft(author, place, 'retried');
    const before = await busy.openRepeats(author);
    const { sent, first } = await busy.whileStopped(nodes[STOPPED]!, async () => {
      const made = await busy.share(author, asset);
      return { sent: made, first: await busy.fanOutOf(author, made) };
    });
    if (first.cores !== 4 || first.unanswered !== 1 || first.rejected !== 0) {
      throw busy.notRun(`three Cores should have taken the share and one not answered: ${first.line}`);
    }

    // The retry, and the acknowledgement of the Core that took it.
    const retried = await busy.arrivals([STOPPED], author, sent, RETRY_MS);
    expect(retried.has(STOPPED), `node${STOPPED} did not get the share within ${RETRY_MS / 1_000} s: ${first.line}`).toBe(true);
    busy.say(`the share made during the stop: ${busy.describeArrivals(retried)}`);
    let seen = '';
    await waitFor(`node6 hears that node${STOPPED} took the share`, 60_000, 500, async () => {
      const now = await busy.openRepeats(author);
      seen = `${JSON.stringify(now)}, before the share ${JSON.stringify(before)}`;
      return now.watched <= before.watched && now.acknowledged > before.acknowledged ? true : null;
    }).catch((err: Error) => { throw new Error(`${err.message}; last seen: ${seen}`); });

    // Another value under the same version: every Core holds the first one and refuses this. The refusal looks
    // like that of a Core that doesn't host the graph. Only a Core that is known to have taken a share stays in,
    // and for node 3 that is known from the retry alone: the `onAcked` of the share's tracking
    // (publishWorkspaceGossip in packages/agent/src/dkg-agent-publish.ts). Without it node 3 is left out below.
    const conflicting = await busy.share(author, await busy.redraft(author, asset, 'another value'));
    const refused = await busy.fanOutOf(author, conflicting);
    if (refused.cores !== 4 || refused.rejected < 4) throw busy.notRun(`all four Cores should have refused another value of the same version: ${refused.line}`);

    // The next two. The three Cores that never stood still are the measure, for the same share at the same moment.
    for (const label of ['next', 'second-next']) {
      const next = await busy.share(author, await busy.draft(author, place, label));
      const went = await busy.fanOutOf(author, next);
      if (went.cores === 0) throw busy.notRun(`a Core subscribes to the graph or follows it by now, so the share took another way: ${went.line}`);
      const seenAt = await busy.arrivals(CORE_NODES, author, next, DIRECT_MS);
      const arrived = `${label} share: ${busy.describeArrivals(seenAt)}; ${went.line}`;
      busy.say(arrived);
      expect(went.cores, `the share should go to all four Cores. ${arrived}`).toBe(4);
      expect([...seenAt.keys()].sort(), `every Core should have the share within ${DIRECT_MS / 1_000} s. ${arrived}`).toEqual(CORE_NODES);
      const others = Math.max(...CORE_NODES.filter((n) => n !== STOPPED).map((n) => seenAt.get(n)!));
      expect(seenAt.get(STOPPED)! - others, `node${STOPPED} should get it about as fast as the others. ${arrived}`).toBeLessThan(10_000);
    }
    expect(await busy.sharedValues(nodes[STOPPED]!, asset), `what node${STOPPED} holds of the share made during its stop`).toEqual([asset.value]);
  }, 600_000);

  it('the kept share reaches the Core once it hosts the graph, and the next ones come directly', async () => {
    if (!kept) throw busy.notRun('no share was kept in the first test of this group');
    const { owner, sent } = kept;
    // Refused for the first time about 50 s after the share, asked again 5 min later in the next pass, sent within 15 s.
    const at = await waitFor(`node${STOPPED} takes the kept share`, Math.max(1_000, sent.at + 450_000 - Date.now()), 1_000, async () =>
      busy.appliedAt(STOPPED, owner, sent),
    ).catch((err: Error) => {
      throw new Error(`${err.message}, 450 s after the share; it refused it ${busy.refusals(STOPPED, owner, sent)} times`);
    });
    const afterMs = at - sent.at;
    busy.say(`the kept share: node${STOPPED} after ${Math.round(afterMs / 1_000)} s`);
    // Older than 5 min, the first envelope is refused by everybody: this one was signed again, and only a kept share is.
    if (afterMs < REFUSAL_HOLD_MS) throw busy.notRun(`the share came after ${afterMs} ms, when a repeat of the first send could still bring it`);
    let values: string[] = [];
    await waitFor(`node${STOPPED} answers with the kept share`, 30_000, 1_000, async () => {
      values = await busy.sharedValues(nodes[STOPPED]!, sent.asset);
      return values.length === 1 && values[0] === sent.asset.value ? true : null;
    }).catch((err: Error) => { throw new Error(`${err.message}; last seen: ${JSON.stringify(values)}`); });

    let last = sent.asset;
    for (const label of ['kept-next', 'kept-second-next']) {
      last = await busy.draft(owner, { contextGraphId: sent.asset.contextGraphId, subGraphName: busy.SUB_GRAPH }, label);
      const next = await busy.share(owner, last);
      const seenAt = await busy.arrivals([STOPPED], owner, next, DIRECT_MS);
      busy.say(`${label} share: ${busy.describeArrivals(seenAt)}`);
      expect(seenAt.has(STOPPED), `node${STOPPED} should have the ${label} share within ${DIRECT_MS / 1_000} s`).toBe(true);
    }
    // Three confirmations are enough, so whose are used is said, not required.
    const confirmedBy = await busy.publish(owner, last);
    const stoppedPeer = (await busy.identify(nodes[STOPPED]!)).peerId;
    busy.say(`the publish confirmed with ${confirmedBy.length} Cores, node${STOPPED} ${confirmedBy.includes(stoppedPeer) ? 'among them' : 'not among them'}`);
  }, 720_000);
});
