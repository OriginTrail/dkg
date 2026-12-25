// SPDX-License-Identifier: Apache-2.0

/**
 * E2E: after an update every node shows the new version of a Knowledge Asset
 * and nothing of the one before.
 *
 * Real agents in the daemon's mode (with data directories, so a registered
 * graph is followed through the author catalogs) over real libp2p on the shared
 * Hardhat chain. One Core, and three Edges that dial only the Core: the graph's
 * owner, a second author, and a node that joins when everything has been
 * published. The graph is public with open publishing.
 *
 * Each node is asked as a user asks it, with the `verifiable-memory` view and
 * without a view, for ALL statements about the asset's subject, and the answer
 * has to be exactly the current version. The two read different graphs: only the
 * view also reads `<graph>/context/<on-chain id>`, where releases up to 10.2.5
 * left the publishing node's old version. "The new value is there" would not
 * have shown it, and neither would a read without the view.
 *
 * Every step builds on the one before; a step whose basis is missing fails as
 * "not evaluated".
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ethers } from 'ethers';
import type { DKGAgent } from '../src/index.js';
import { DKGAgentBase } from '../src/dkg-agent-base.js';
import { RealChainAgents, connectWithIdentify, dialableAddress, pollUntil } from './_helpers/real-chain-agent.js';
import { subscribeToPublicGraph, writeAndShare } from './_helpers/public-graph-member.js';
import {
  HARDHAT_KEYS,
  createProvider,
  getSharedContext,
  revertSnapshot,
  takeSnapshot,
} from '../../chain/test/evm-test-context.js';
import { mintTokens } from '../../chain/test/hardhat-harness.js';

// The nodes read the chain at different moments, so an Edge can ask the Core for a new asset before the Core
// has it. An Edge that knows no other holder (the late one cannot resolve the owner's node) then asks again
// only after a pause, and so does a node whose fetch of an update failed: about a minute by default, then two
// or three times as long after each round, which two or three rounds take past the waits here. So this file's
// nodes sweep every 5 s and set the ordinary maximum to 20 s: a failed update waits 20 s at most, a new asset
// about 5, 15, then 40 s. Set before the agent package loads, which reads them once.
const reconcileTimers = vi.hoisted(() => {
  const timers = { DKG_VM_RECONCILE_INTERVAL_MS: '5000', DKG_VM_RECONCILE_BACKOFF_MAX_MS: '20000' };
  const before = Object.fromEntries(Object.keys(timers).map((name) => [name, process.env[name]]));
  Object.assign(process.env, timers);
  return before;
});

const NAME = 'http://schema.org/name';
const NOTE = 'http://schema.org/description';
/** A run of this file never collides with another run's graphs. */
const RUN = Date.now().toString(36);
const OWNER_KEY = HARDHAT_KEYS.EXTRA2;
const SECOND_AUTHOR_KEY = HARDHAT_KEYS.EXTRA1;
const REPORTS = 'reports';
/**
 * The longest regular way is an update's: its events are read once a minute on a 12 s timer, a node that has
 * the new version staged waits 30 s more, and a failed fetch is repeated after at most 20 s. The rest is for
 * a slow runner.
 */
const ARRIVAL_MS = 180_000;

interface Asset {
  readonly author: DKGAgent;
  readonly name: string;
  readonly subject: string;
  readonly subGraphName?: string;
  /** Set by the first publish; every update has to keep it. */
  ual?: string;
}

const pool = new RealChainAgents();
const tempDirs: string[] = [];
let fileSnapshot: string;
let core: DKGAgent;
let owner: DKGAgent;
let secondAuthor: DKGAgent;
let contextGraphId: string;
let onChainId: string;
let rootAsset: Asset;
let subGraphAsset: Asset;
/** Every node that has to show the graph, by the name it has in messages. */
const readers: Record<string, DKGAgent> = {};
const done = new Set<string>();

function buildsOn(step: string): void {
  expect(done.has(step), `not evaluated: "${step}" did not pass`).toBe(true);
}

async function start(name: string, operationalKey: string): Promise<DKGAgent> {
  const dataDir = await mkdtemp(join(tmpdir(), 'dkg-e2e-update-readers-'));
  tempDirs.push(dataDir);
  const isCore = operationalKey === HARDHAT_KEYS.CORE_OP;
  const agent = await pool.create({
    name,
    operationalKey,
    listenHost: '127.0.0.1',
    dataDir,
    nodeRole: isCore ? 'core' : 'edge',
    // An Edge dials the Core at start and runs no mDNS.
    ...(isCore ? {} : { bootstrapPeers: [dialableAddress(core)] }),
  });
  await agent.start();
  if (!isCore) await connectWithIdentify(agent, core);
  return agent;
}

const scopeOf = (asset: Asset) => (asset.subGraphName === undefined ? {} : { subGraphName: asset.subGraphName });

/** Two statements; the second has another predicate in every version, so a leftover of it is seen as well. */
function version(asset: Asset, label: string) {
  return [
    { subject: asset.subject, predicate: NAME, object: `"${label}"` },
    { subject: asset.subject, predicate: `${NOTE}-${label}`, object: `"only in ${label}"` },
  ];
}

/** `POST /api/knowledge-assets`, `swm/share` and `vm/publish`; an update reopens the asset with an empty draft first. */
async function publishVersion(asset: Asset, label: string): Promise<void> {
  const scope = scopeOf(asset);
  if (asset.ual !== undefined) {
    // `wm/pull-from` unlocks the published asset, `wm/discard` drops the statements it copied into the draft.
    await asset.author.assertion.pullFrom(contextGraphId, asset.name, 'vm', { ...scope, onConflict: 'replace' });
    await asset.author.assertion.discard(contextGraphId, asset.name, scope);
  }
  await writeAndShare(asset.author, contextGraphId, asset.name, version(asset, label), asset.subGraphName);
  const published = await asset.author.publishFromFinalizedAssertion(contextGraphId, asset.name, scope);
  expect(published.status, `"${asset.name}" ${label}`).toBe('confirmed');
  if (asset.ual !== undefined) expect(published.ual, `${label} is the same asset`).toBe(asset.ual);
  asset.ual = published.ual;
}

/** All the node answers about the asset's subject. */
async function shown(reader: DKGAgent, asset: Asset) {
  const read = async (options: { view?: 'verifiable-memory'; subGraphName?: string }) => {
    const result = await reader.query(`SELECT ?o WHERE { <${asset.subject}> ?p ?o }`, { contextGraphId, ...options });
    return result.bindings.map((row) => String(row['o'])).sort();
  };
  return {
    view: await read({ view: 'verifiable-memory' }),
    withoutView: await read(scopeOf(asset)),
    // A sub-graph's asset does not show up in the graph's root.
    ...(asset.subGraphName === undefined ? {} : { root: await read({}) }),
  };
}

function exactly(asset: Asset, label: string) {
  const values = version(asset, label).map((statement) => statement.object).sort();
  return { view: values, withoutView: values, ...(asset.subGraphName === undefined ? {} : { root: [] }) };
}

async function expectEveryNodeShows(asset: Asset, label: string): Promise<void> {
  await Promise.all(Object.entries(readers).map(([who, reader]) => expect.poll(
    () => shown(reader, asset),
    { timeout: ARRIVAL_MS, interval: 1_000, message: `what ${who} shows of "${asset.subject}" at ${label}` },
  ).toEqual(exactly(asset, label))));
}

beforeAll(async () => {
  expect([DKGAgentBase.VM_RECONCILE_SWEEP_INTERVAL_MS, DKGAgentBase.VM_RECONCILE_NEGATIVE_BACKOFF_MAX_MS],
    'this file\'s reconcile timers').toEqual([5_000, 20_000]);
  fileSnapshot = await takeSnapshot();
  const { hubAddress } = getSharedContext();
  for (const key of [OWNER_KEY, SECOND_AUTHOR_KEY]) {
    await mintTokens(createProvider(), hubAddress, HARDHAT_KEYS.DEPLOYER, new ethers.Wallet(key).address, ethers.parseEther('50000000'));
  }
}, 120_000);

afterAll(async () => {
  await pool.stopAll();
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  await revertSnapshot(fileSnapshot);
  for (const [name, value] of Object.entries(reconcileTimers)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
}, 120_000);

describe('E2E: every node shows exactly the current version of an updated asset', () => {
  it('the owner registers the graph and a sub-graph, and a second author subscribes', async () => {
    core = await start('UpdateReadersCore', HARDHAT_KEYS.CORE_OP);
    owner = await start('UpdateReadersOwner', OWNER_KEY);
    secondAuthor = await start('UpdateReadersSecond', SECOND_AUTHOR_KEY);
    const ownerAddress = owner.getDefaultAgentAddress()!.toLowerCase();
    contextGraphId = `${ownerAddress}/update-readers-${RUN}`;
    await owner.createContextGraph({
      id: contextGraphId, name: 'Update readers E2E', description: '', accessPolicy: 0, callerAgentAddress: ownerAddress,
    });
    const registered = await owner.registerContextGraph(contextGraphId, {
      accessPolicy: 0, publishPolicy: 1, callerAgentAddress: ownerAddress,
    });
    onChainId = String(registered.onChainId);
    expect(Number(onChainId)).toBeGreaterThan(0);
    await owner.createSubGraph(contextGraphId, REPORTS);
    await subscribeToPublicGraph(secondAuthor, contextGraphId, onChainId);
    for (const node of [owner, secondAuthor]) {
      await expect.poll(() => node.resolveRfc64CatalogReceiverAuthorityV1(contextGraphId), {
        timeout: 60_000, message: 'the graph is followed as a daemon follows it',
      }).toMatchObject({ mode: 'catalog' });
    }
    const ready = await pollUntil(
      () => (core as unknown as { vmReconcileRuntimeReady: boolean }).vmReconcileRuntimeReady,
      (value) => value,
      60_000,
      200,
    );
    expect(ready, 'the Core can sign for a publish').toBe(true);
    Object.assign(readers, { 'the owner': owner, 'the second author': secondAuthor, 'the Core': core });
    rootAsset = { author: owner, name: 'field-notes', subject: `urn:e2e:update-readers:${RUN}:root` };
    subGraphAsset = {
      author: owner, name: 'monthly-report', subject: `urn:e2e:update-readers:${RUN}:sub-graph`, subGraphName: REPORTS,
    };
    done.add('setup');
  }, 300_000);

  it('after the publish and after each of two updates the publisher, a connected node and the Core show that version only', async () => {
    buildsOn('setup');
    for (const label of ['v1', 'v2', 'v3']) {
      await publishVersion(rootAsset, label);
      await publishVersion(subGraphAsset, label);
      // Every node has shown the old version here before the next one replaces it.
      await expectEveryNodeShows(rootAsset, label);
      await expectEveryNodeShows(subGraphAsset, label);
    }
    done.add('updates');
  }, 1_200_000);

  it('a node that joins after the updates shows the last version only, and so do the others still', async () => {
    buildsOn('updates');
    const late = await start('UpdateReadersLate', HARDHAT_KEYS.EXTRA3);
    await subscribeToPublicGraph(late, contextGraphId, onChainId);
    readers['the node that joined late'] = late;
    await expectEveryNodeShows(rootAsset, 'v3');
    await expectEveryNodeShows(subGraphAsset, 'v3');
    done.add('late joiner');
  }, 600_000);

  it('two authors use the same asset name in the same graph: both assets stay, and each author updates only their own', async () => {
    buildsOn('late joiner');
    const sameName: Asset = { author: secondAuthor, name: rootAsset.name, subject: `urn:e2e:update-readers:${RUN}:second` };
    await publishVersion(sameName, 'theirs-1');
    expect(sameName.ual, 'the second author has an asset of their own').not.toBe(rootAsset.ual);
    await expectEveryNodeShows(sameName, 'theirs-1');
    await expectEveryNodeShows(rootAsset, 'v3');

    await publishVersion(sameName, 'theirs-2');
    await expectEveryNodeShows(sameName, 'theirs-2');
    await expectEveryNodeShows(rootAsset, 'v3');

    await publishVersion(rootAsset, 'v4');
    await expectEveryNodeShows(rootAsset, 'v4');
    await expectEveryNodeShows(sameName, 'theirs-2');
  }, 1_200_000);
});
