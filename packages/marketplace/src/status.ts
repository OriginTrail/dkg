// SPDX-License-Identifier: Apache-2.0

/**
 * The marketplace's status (`GET /api/marketplace/status`): what every page's
 * epoch clock reads, and what Overview says of the node. It answers while
 * buying and selling are off: of the chain it reads only the running epoch's
 * times and the node's identity, and the rest the daemon knows without asking
 * the chain. Times are chain seconds.
 */
import type { MarketplaceChainAdapter } from '@origintrail-official/dkg-chain';
import type { Fx } from './config.js';
import type { MarketplaceSettings } from './settings.js';

/** A Core node can sell; an Edge node only buys. */
export type NodeRole = 'core' | 'edge';

/** The chain the node runs on: its EVM chain id and a name to show. */
export interface ChainName {
  chainId: number;
  name: string;
}

/** `GET /status`. */
export interface MarketplaceStatus {
  /** Whether the buyer runs: the node funds its plan and its gateway answers. */
  buying: boolean;
  /** Whether the seller runs. */
  selling: boolean;
  role: NodeRole;
  /** The running epoch, its start and end, and the epoch length. */
  epoch: number;
  startsAt: number;
  endsAt: number;
  epochSeconds: number;
  chain: ChainName;
  /** The wallet that pays for subscriptions: the running buyer's, else the one the settings name; null when none does. */
  buyerWallet: string | null;
  /** The node's identity on chain, which it sells as; null without one. */
  identityId: number | null;
  /**
   * The Marketplace Context Graph, where offers are published, and whether it admits this node, read as the seller and
   * the buyer's gateway read it before they subscribe: refused, failed, or not read in time, it does not. Null when the
   * node names no graph.
   */
  graph: { id: string; admitted: boolean } | null;
  /** The reference rate the catalog shows USD by. */
  fx: Fx;
  /**
   * Whether the node config holds marketplace changes the running node has not applied: it reads them when it
   * starts. Absent when it holds none.
   */
  restartNeeded?: boolean;
  /** The settings `PUT /settings` writes, as saved, when they differ from those the node runs with. */
  pendingSettings?: MarketplaceSettings;
}

/** What the daemon knows of the node without the chain, for `statusView`. */
export interface StatusFacts {
  buying: boolean;
  selling: boolean;
  role: NodeRole;
  /** The chain its config names; null when the config names no chain id, and the chain is asked. */
  chain: ChainName | null;
  buyerWallet: string | null;
  graph: { id: string; admitted: boolean } | null;
  fx: Fx;
}

/** The names of the chains the node knows, by EVM chain id. */
const CHAIN_NAMES: Readonly<Record<number, string>> = {
  8453: 'Base',
  84532: 'Base Sepolia',
  100: 'Gnosis',
  10200: 'Gnosis Chiado',
  2043: 'NeuroWeb',
  20430: 'NeuroWeb Testnet',
  31337: 'Hardhat',
};

const named = (chainId: number, prefix?: string): ChainName => ({ chainId, name: CHAIN_NAMES[chainId] ?? prefix ?? `chain ${chainId}` });

/**
 * The chain a node config's chain id names: `base:84532`, or a bare `84532`. Its name is the chain's own where the
 * node knows it, else the id's prefix; `null` when the id names no chain.
 */
export function chainNameOf(configured: string | undefined): ChainName | null {
  const match = /^(?:([a-z][a-z0-9-]*):)?(\d{1,15})$/i.exec(configured?.trim() ?? '');
  return match ? named(Number(match[2]), match[1]) : null;
}

/**
 * The status: the running epoch and the node's identity from the chain, and the rest as the daemon knows it. The
 * marketplace's contracts are looked up each time, so a chain without them is refused whether or not the config names
 * it (`HubContractNotFoundError`); their chain's id names the chain only when the config names none.
 */
export async function statusView(chain: MarketplaceChainAdapter, facts: StatusFacts): Promise<MarketplaceStatus> {
  const [times, identityId, contracts] = await Promise.all([
    chain.getEpochTimes(),
    chain.getIdentityId(),
    chain.getMarketplaceContracts(),
  ]);
  return {
    buying: facts.buying,
    selling: facts.selling,
    role: facts.role,
    epoch: times.epoch,
    startsAt: times.startsAt,
    endsAt: times.endsAt,
    epochSeconds: times.endsAt - times.startsAt,
    chain: facts.chain ?? named(contracts.chainId),
    buyerWallet: facts.buyerWallet,
    identityId: identityId > 0n ? Number(identityId) : null,
    graph: facts.graph,
    fx: facts.fx,
  };
}
