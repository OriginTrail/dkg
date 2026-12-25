import * as fs from 'fs';
import * as path from 'path';

import { Interface, MaxUint256, ZeroAddress, getAddress } from 'ethers';
import type { HardhatRuntimeEnvironment } from 'hardhat/types';

/**
 * OT-RFC-76 audited extras: authors to list on existing graphs in the switch
 * transaction, beside each graph's owner and roster. Optional, per network:
 * `deployments/<network>_ot_rfc_76_extra_publishers.json` holding
 * `{ "contextGraphIds": ["23"], "publishers": ["0x…"] }` (pairs by position).
 */
export type ExtraPublishers = { contextGraphIds: bigint[]; publishers: string[] };

export function loadExtraPublishers(file: string): ExtraPublishers | undefined {
  if (!fs.existsSync(file)) return undefined;
  const raw = JSON.parse(fs.readFileSync(file, 'utf-8')) as {
    contextGraphIds?: unknown;
    publishers?: unknown;
  };
  const ids = raw?.contextGraphIds;
  const publishers = raw?.publishers;
  if (!Array.isArray(ids) || !Array.isArray(publishers) || ids.length !== publishers.length) {
    throw new Error(`OT-RFC-76: ${file} needs contextGraphIds and publishers of equal length`);
  }
  return {
    contextGraphIds: ids.map((id) => {
      if ((typeof id !== 'string' && !Number.isSafeInteger(id)) || !/^[1-9]\d*$/.test(String(id)) || BigInt(id) > MaxUint256) {
        throw new Error(`OT-RFC-76: invalid context graph id in ${file}: ${id}`);
      }
      return BigInt(id);
    }),
    publishers: publishers.map((p) => {
      const publisher = typeof p === 'string' ? getAddress(p) : ZeroAddress;
      if (publisher === ZeroAddress) {
        throw new Error(`OT-RFC-76: invalid publisher in ${file}: ${p}`);
      }
      return publisher;
    }),
  };
}

/** Check the audited extras against the active graph storage before any deployment. */
export async function publisherSwitchCalls(hre: HardhatRuntimeEnvironment): Promise<string[]> {
  const file = path.join(hre.config.paths.deployments, `${hre.network.name}_ot_rfc_76_extra_publishers.json`);
  const extras = loadExtraPublishers(file);
  if (!extras?.contextGraphIds.length) return [];
  const hub = await hre.ethers.getContractAt('Hub', hre.helpers.contractDeployments.contracts.Hub.evmAddress);
  const storage = await hre.ethers.getContractAt('ContextGraphStorage', await hub.getAssetStorageAddress('ContextGraphStorage'));
  const latest = await storage.getLatestContextGraphId();
  const lists = new Map<bigint, Set<string>>();
  for (const [i, id] of extras.contextGraphIds.entries()) {
    if (id > latest) throw new Error(`OT-RFC-76: unknown graph ${id} in ${file}`);
    let list = lists.get(id);
    if (!list) {
      const [policy] = await storage.getPublishPolicy(id);
      if (policy !== 0n) throw new Error(`OT-RFC-76: graph ${id} in ${file} is open`);
      // Match _legacyPublishers: owner first, then roster order up to MAX_PUBLISHERS.
      const owner = await storage.getContextGraphOwner(id);
      const roster: string[] = await storage.getParticipantAgents(id);
      const members = new Set([owner, ...roster].map((key) => getAddress(key)));
      list = new Set([...members].slice(0, 64));
      lists.set(id, list);
    }
    list.add(extras.publishers[i]);
    if (list.size > 64) throw new Error(`OT-RFC-76: graph ${id} exceeds 64 publishers with its audited extras`);
  }
  // Each distinct author writes at least two fresh slots (array entry and
  // position). Even this lower bound can exceed the per-transaction cap.
  // A rehearsal must still estimate the entire Hub transaction, including
  // initializers, list metadata, reads, logs and calldata.
  let writes = 0n;
  for (const list of lists.values()) writes += BigInt(list.size) * 2n;
  if (writes * 20_000n > 16_777_216n) {
    throw new Error(`OT-RFC-76: audited extras alone exceed the transaction gas cap in ${file}. Rehearse a revised switch.`);
  }
  return existingGraphExtrasCalls(hre.helpers.getAbi('ContextGraphs'), extras);
}

/** Recover only explicitly identified contracts from a run interrupted before 998. */
export async function resumePublisherSwitch(hre: HardhatRuntimeEnvironment, expectedStore: string) {
  const helpers = hre.helpers;
  const contracts = helpers.contractDeployments.contracts;
  const store = 'ContextGraphPublisherStorage';
  if (!helpers.isDeployed(store) || getAddress(contracts[store].evmAddress) !== getAddress(expectedStore)) {
    throw new Error('OT-RFC-76: recovery address does not match the staged publisher store.');
  }
  const hubAddress = getAddress(contracts.Hub.evmAddress);
  const hub = await hre.ethers.getContractAt('Hub', hubAddress);
  if (await hub['isContract(string)'](store)) throw new Error('OT-RFC-76: cannot resume an activated store.');
  const current = getAddress(await hub.getContractAddress('ContextGraphs'));
  const facade = contracts.ContextGraphs;
  const stagedFacade = helpers.isDeployed('ContextGraphs');
  // Before 051, the file still names the old live facade with deployed=false.
  // After 051, it must name a different, as yet unregistered facade.
  if (!facade || (getAddress(facade.evmAddress) === current) === stagedFacade) {
    throw new Error('OT-RFC-76: staged facade status conflicts with the live Hub.');
  }
  const staged = [store];
  if (stagedFacade) staged.push('ContextGraphs');
  const registrations = [];
  for (const name of staged) {
    const addr = getAddress(contracts[name].evmAddress);
    const artifact = await hre.artifacts.readArtifact(name);
    const code = await hre.ethers.provider.getCode(addr);
    if (code === '0x' || code.toLowerCase() !== artifact.deployedBytecode.toLowerCase()) {
      throw new Error(`OT-RFC-76: unexpected bytecode at staged ${name} ${addr}.`);
    }
    const deployed = await hre.ethers.getContractAt(name, addr);
    if (getAddress(await deployed.hub()) !== hubAddress) throw new Error(`OT-RFC-76: staged ${name} has a different Hub.`);
    registrations.push({ name, addr });
  }
  const calls = await publisherSwitchCalls(hre);
  helpers.newContracts.push(...registrations);
  helpers.publisherSwitchCalls = calls;
}

/**
 * The forwarded calls the OT-RFC-76 switch transaction (998) carries: only the
 * audited extras, when the network has any. Each extra first writes its
 * graph's own list (owner, then roster, up to the cap), so the work is bounded
 * by the extras file. Every other existing graph gets its list after the
 * switch, in bounded batches (`fillBatches`,
 * `scripts/fill-context-graph-publishers.ts`); until then the facade checks
 * its authors against that same list.
 */
export function existingGraphExtrasCalls(contextGraphsAbi: readonly unknown[], extras?: ExtraPublishers): string[] {
  if (!extras || extras.contextGraphIds.length === 0) return [];
  const iface = new Interface(contextGraphsAbi as never);
  return [iface.encodeFunctionData('addExistingGraphPublishers', [extras.contextGraphIds, extras.publishers])];
}

export type FillBatchOptions = {
  /** Most graphs without a list per transaction to try first. */
  batchSize: number;
  /** A batch whose estimate is above this is halved; one graph above it stops the run. */
  maxGas: bigint;
  /** Gas estimate of `fillExistingGraphPublishers(from, to)` as the Hub would run it. */
  estimate: (from: bigint, to: bigint) => Promise<bigint>;
  /** Send (or print) `fillExistingGraphPublishers(from, to)`. */
  send: (from: bigint, to: bigint, estimatedGas: bigint) => Promise<void>;
};

/**
 * Write the lists of the curated graphs still without one
 * (`fillExistingGraphPublishers(from, to)` ranges), each range covering at
 * most `batchSize` of them and estimated at most `maxGas`. A range whose
 * estimate is too high, or fails (a call over the block gas limit cannot be
 * estimated at all), is halved until it fits; a single graph is at most
 * `MAX_PUBLISHERS` entries, so it fits under a sane limit, and one whose
 * estimate fails stops the run with that error. A range may span ids that
 * need nothing (open graphs, graphs with a list): the facade skips them.
 * Returns the ranges in the order they were sent.
 */
export async function runFillBatches(
  pendingIds: readonly bigint[],
  opts: FillBatchOptions,
): Promise<[bigint, bigint][]> {
  if (!Number.isInteger(opts.batchSize) || opts.batchSize < 1) {
    throw new Error(`OT-RFC-76: the batch size must be a positive integer, got ${opts.batchSize}`);
  }
  const ids = [...new Set(pendingIds)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const sent: [bigint, bigint][] = [];
  let size = opts.batchSize;
  for (let i = 0; i < ids.length; ) {
    const chunk = ids.slice(i, i + size);
    const from = chunk[0];
    const to = chunk[chunk.length - 1];
    let gas: bigint | undefined;
    try {
      gas = await opts.estimate(from, to);
    } catch (error) {
      if (chunk.length === 1) throw error;
    }
    if (gas === undefined || gas > opts.maxGas) {
      if (chunk.length === 1) {
        throw new Error(`OT-RFC-76: graph ${from} alone needs ${gas} gas, over the ${opts.maxGas} limit`);
      }
      size = Math.ceil(chunk.length / 2);
      continue;
    }
    await opts.send(from, to, gas);
    sent.push([from, to]);
    i += chunk.length;
  }
  return sent;
}
