/**
 * The store that `dkg` provisions, on real Docker with the image pinned in
 * blazegraph-image.json: write and read back, the two wipes after a chain
 * reset, the identity tag, and the second provisioning of the same container.
 * The unit tests of these parts check what we send to a stand-in; this file
 * checks what Blazegraph and Docker make of it.
 *
 * Needs Docker and the built CLI dependencies; CI runs it in the Blazegraph
 * lane (test-policy/test-routes.json). Locally, from packages/cli:
 *   pnpm exec vitest run --config vitest.blazegraph-docker.config.ts test-live/blazegraph-docker-store.test.ts
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { BlazegraphStore } from '@origintrail-official/dkg-storage';
import {
  provisionBlazegraphDocker,
  type ProvisionBlazegraphDockerResult,
} from '../src/daemon/blazegraph-docker.js';
import { chainResetWipe } from '../src/daemon/chain-reset-wipe.js';
import {
  checkOrSetStoreIdentity,
} from '../src/daemon/store-health-check.js';

const V10_GRAPH = 'did:dkg:context-graph:integration-test';
const OTHER_GRAPH = 'urn:other-app:integration-cotenant';

function execDocker(args: readonly string[], timeoutMs = 30_000): Promise<void> {
  return new Promise<void>((resolve) => {
    const child = spawn('docker', [...args], { stdio: 'ignore' });
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.once('close', () => { clearTimeout(timer); resolve(); });
    child.once('error', () => { clearTimeout(timer); resolve(); });
  });
}

describe('a provisioned Blazegraph store', () => {
  let provisioned: ProvisionBlazegraphDockerResult | null = null;
  let store: BlazegraphStore | null = null;
  let dataDir: string;
  // A namespace, and so a container, of this run's own: no container that was here before is used.
  const namespace = `integ-${process.pid}-${Date.now().toString(36)}`;

  beforeAll(async () => {
    dataDir = await mkdtemp(join(tmpdir(), 'dkg-blaze-integ-'));

    provisioned = await provisionBlazegraphDocker({
      namespace,
      // Clear of the lane's own Blazegraph service on 9999.
      port: 19_970,
      portRange: 10,
      // 120 s instead of the 30 s provisioner default — a cold image pull
      // plus JVM warmup can take 60 s+ on smaller hosts. This remains "as fast
      // as the container becomes ready", since we poll every second.
      pollTimeoutMs: 120_000,
      log: () => {},
    });

    expect(provisioned.reused).toBe(false);
    store = new BlazegraphStore(provisioned.url);
  }, /* timeoutMs */ 180_000);

  afterAll(async () => {
    try { await store?.close(); } catch { /* ignore */ }
    // Only what this run created: its container and its journal volume.
    if (provisioned && !provisioned.reused) {
      await execDocker(['rm', '-f', provisioned.containerName]);
      await execDocker(['volume', 'rm', '-f', `${provisioned.containerName}-data`]);
    }
    if (dataDir) {
      await rm(dataDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }, /* timeoutMs */ 60_000);

  // -----------------------------------------------------------------
  // Adapter round-trip — insert / query / count / delete patterns.
  // -----------------------------------------------------------------

  it('insert + SELECT count → real Blazegraph returns the right total', async () => {
    expect(store).not.toBeNull();
    await store!.insert([
      { subject: 'urn:integ:s1', predicate: 'urn:integ:p', object: 'urn:integ:o1', graph: V10_GRAPH },
      { subject: 'urn:integ:s2', predicate: 'urn:integ:p', object: 'urn:integ:o2', graph: V10_GRAPH },
      { subject: 'urn:integ:s3', predicate: 'urn:integ:p', object: 'urn:integ:o3', graph: V10_GRAPH },
    ]);
    const count = await store!.countQuads(V10_GRAPH);
    expect(count).toBe(3);
  });

  it('ASK over real Blazegraph returns the right boolean', async () => {
    const result = await store!.query(
      `ASK { GRAPH <${V10_GRAPH}> { <urn:integ:s1> ?p ?o } }`,
    );
    expect(result.type).toBe('boolean');
    if (result.type === 'boolean') {
      expect(result.value).toBe(true);
    }
  });

  it('deleteByPattern reduces the count', async () => {
    const before = await store!.countQuads(V10_GRAPH);
    const removed = await store!.deleteByPattern({
      subject: 'urn:integ:s2',
      graph: V10_GRAPH,
    });
    expect(removed).toBeGreaterThanOrEqual(1);
    const after = await store!.countQuads(V10_GRAPH);
    expect(after).toBe(before - removed);
  });

  // -----------------------------------------------------------------
  // Scoped DELETE — the safety guarantee for shared instances.
  // -----------------------------------------------------------------

  it('chainResetWipe scoped DELETE leaves non-V10 named graphs alone', async () => {
    // Seed: V10 data in did:dkg:context-graph:* + co-tenant data in a
    // non-V10 graph. The scoped wipe must remove the V10 quads and
    // preserve the co-tenant ones.
    await store!.insert([
      { subject: 'urn:integ:scoped-v10', predicate: 'urn:p', object: 'urn:o', graph: V10_GRAPH },
      { subject: 'urn:integ:cotenant', predicate: 'urn:p', object: 'urn:o', graph: OTHER_GRAPH },
    ]);
    expect(await store!.countQuads(V10_GRAPH)).toBeGreaterThan(0);
    expect(await store!.countQuads(OTHER_GRAPH)).toBeGreaterThan(0);

    // First call seeds the marker so the second is recognised as a
    // chain-reset event.
    await chainResetWipe({
      dataDir,
      currentMarker: 'seed-marker',
      storeConfig: {
        backend: 'blazegraph',
        options: { url: provisioned!.url, managedByDkg: false },
      },
    });

    // Now bump the marker → scoped DELETE on the remote.
    const wipe = await chainResetWipe({
      dataDir,
      currentMarker: 'bumped-marker',
      storeConfig: {
        backend: 'blazegraph',
        options: { url: provisioned!.url, managedByDkg: false },
      },
    });
    expect(wipe.status).toBe('completed');
    expect(wipe.failedFiles).toEqual([]);

    expect(await store!.countQuads(V10_GRAPH)).toBe(0);
    // Critical assertion: co-tenant data survived.
    expect(await store!.countQuads(OTHER_GRAPH)).toBeGreaterThan(0);

    // Cleanup so subsequent tests don't see the co-tenant quad.
    await store!.deleteByPattern({ graph: OTHER_GRAPH });
  });

  // -----------------------------------------------------------------
  // DROP ALL — fast path for DKG-managed namespaces.
  // -----------------------------------------------------------------

  it('chainResetWipe managedByDkg=true issues DROP ALL — wipes every graph', async () => {
    await store!.insert([
      { subject: 'urn:integ:drop-v10', predicate: 'urn:p', object: 'urn:o', graph: V10_GRAPH },
      { subject: 'urn:integ:drop-other', predicate: 'urn:p', object: 'urn:o', graph: OTHER_GRAPH },
    ]);

    // Marker has to differ from the persisted one to trigger the wipe.
    const wipe = await chainResetWipe({
      dataDir,
      currentMarker: 'drop-all-marker',
      storeConfig: {
        backend: 'blazegraph',
        options: { url: provisioned!.url, managedByDkg: true },
      },
    });
    expect(wipe.status).toBe('completed');
    expect(wipe.failedFiles).toEqual([]);

    // Both graphs gone — DROP ALL is unconditional.
    expect(await store!.countQuads(V10_GRAPH)).toBe(0);
    expect(await store!.countQuads(OTHER_GRAPH)).toBe(0);
  });

  // -----------------------------------------------------------------
  // Namespace identity tag round-trip.
  // -----------------------------------------------------------------

  it('checkOrSetStoreIdentity round-trips against a real namespace', async () => {
    // The provisioner-created namespace starts with no identity tag.
    // Use a fresh sub-namespace so the round-trip is deterministic
    // regardless of test order: clear any prior tag first.
    await store!.dropGraph('urn:dkg:store-meta');

    const first = await checkOrSetStoreIdentity({
      storeConfig: {
        backend: 'blazegraph',
        options: { url: provisioned!.url },
      },
      nodeName: 'alice-integ',
    });
    expect(first).toMatchObject({ ok: true, action: 'tagged' });

    const second = await checkOrSetStoreIdentity({
      storeConfig: {
        backend: 'blazegraph',
        options: { url: provisioned!.url },
      },
      nodeName: 'alice-integ',
    });
    expect(second).toMatchObject({ ok: true, action: 'matched' });

    const third = await checkOrSetStoreIdentity({
      storeConfig: {
        backend: 'blazegraph',
        options: { url: provisioned!.url },
      },
      nodeName: 'bob-integ',
    });
    expect(third).toMatchObject({ ok: false, action: 'mismatch', existingNodeName: 'alice-integ', expectedNodeName: 'bob-integ' });
  });

  // -----------------------------------------------------------------
  // Provisioner idempotency — second call reuses the running container.
  // -----------------------------------------------------------------

  it('provisionBlazegraphDocker second call reuses the running container', async () => {
    const again = await provisionBlazegraphDocker({
      namespace,
      log: () => {},
    });
    expect(again.containerName).toBe(provisioned!.containerName);
    expect(again.port).toBe(provisioned!.port);
    expect(again.reused).toBe(true);
    // Namespace was created on first run; second run must NOT try to
    // re-create it (Blazegraph 409s on duplicates).
    expect(again.namespaceCreated).toBe(false);
  });
});
