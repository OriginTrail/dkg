// SPDX-License-Identifier: Apache-2.0
// V10 Publishing Conviction NFT operator routes (see docs/ARCHITECTURE.md
// § #519). Owner-gated writes: owner revert → 403, no-chain → 503.

import { ethers } from 'ethers';
import {
  isPcaUnavailableError,
  type PcaContracts,
  type V10PublishingConvictionAccountInfo,
} from '@origintrail-official/dkg-chain';
import {
  jsonResponse,
  respondIfChainRpcTransportError,
} from '../http-utils.js';
import type { RequestContext } from './context.js';
import { parseUint72Decimal } from '@origintrail-official/dkg-core';
import { canAdministerNode } from '../../auth.js';
import {
  executeRestrictedBrowserWalletRpcBody,
  type RestrictedEthCall,
} from './restricted-browser-wallet-rpc.js';

export const ZERO = '0x0000000000000000000000000000000000000000';
export const PCA_RPC_PROXY_PATH = '/api/pca/rpc';
const PCA_RPC_NFT_CALL_SELECTORS = new Set([
  '0x70a08231', // balanceOf(address)
  '0x2f745c59', // tokenOfOwnerByIndex(address,uint256)
  '0x6352211e', // ownerOf(uint256)
  '0xfe57623b', // getDiscountBps(uint96)
]);
const PCA_RPC_TOKEN_CALL_SELECTORS = new Set([
  '0x70a08231', // balanceOf(address)
  '0xdd62ed3e', // allowance(address,address)
]);
export const FEATURE_UNAVAILABLE_503 = {
  error:
    'Chain adapter does not expose V10 Publishing Conviction NFT methods — ' +
    'PCA management is not available on this deployment',
};

export function safeParseJson(body: string): { ok: true; value: any } | { ok: false; error: string } {
  try {
    return { ok: true, value: JSON.parse(body) };
  } catch (e: any) {
    return { ok: false, error: `Invalid JSON: ${e?.message ?? String(e)}` };
  }
}

export function walletRpcUrlsForResponse(contracts: PcaContracts): string[] {
  return (contracts.walletRpcUrls ?? []).filter((rpcUrl) => /^https?:\/\//i.test(rpcUrl));
}

function pcaRpcEthCallError(
  call: RestrictedEthCall,
  contracts: Pick<PcaContracts, 'nft' | 'token'>,
): string | null {
  let target: string;
  let nft: string;
  let token: string;
  try {
    target = ethers.getAddress(call.to).toLowerCase();
    nft = ethers.getAddress(contracts.nft).toLowerCase();
    token = ethers.getAddress(contracts.token).toLowerCase();
  } catch {
    return 'PCA RPC eth_call target address is invalid';
  }
  const selector = call.data.slice(0, 10).toLowerCase();
  if (target === nft && PCA_RPC_NFT_CALL_SELECTORS.has(selector)) return null;
  if (target === token && PCA_RPC_TOKEN_CALL_SELECTORS.has(selector)) return null;
  return 'PCA RPC eth_call target or selector is not allowed';
}

export async function handlePcaRpcBody(
  agent: RequestContext['agent'],
  body: string,
) {
  return executeRestrictedBrowserWalletRpcBody(body, {
    unavailableMessage: FEATURE_UNAVAILABLE_503.error,
    methodErrorPrefix: 'PCA RPC',
    allowFullTransactionsForExactBlocks: true,
    authorizeEthCall: async (call) => {
      const contracts = await agent.getPublishingConvictionContracts();
      return contracts === null
        ? { available: false }
        : { available: true, error: pcaRpcEthCallError(call, contracts) };
    },
    request: (method, params) => agent.requestBrowserWalletRpc(method, params),
    isUnavailableError: (error, message) => isNoChain(message) || isPcaUnavailable(error, message),
    readErrorPrefix: 'PCA RPC read failed',
  });
}

// Owner-gated write by a non-owner daemon EOA -> 403 (distinct from 500
// RPC / 503 no-chain). `NotAccountAdmin` kept for legacy parity.
export function isOwnerRevert(msg: string): boolean {
  return /NotAccountOwner|NotAccountAdmin/i.test(msg);
}

// NoChainAdapter throws `noChain()` instead of returning null → 503.
function isNoChain(msg: string): boolean {
  return /No blockchain configured/i.test(msg);
}

// DKGPublishingConvictionNFT undeployed on the Hub → 503 (capability
// gap, not a caller error). Typed error first, message fallback second.
function isPcaUnavailable(err: unknown, msg: string): boolean {
  return isPcaUnavailableError(err) || /not deployed on this Hub/i.test(msg);
}

// Deterministic PCA contract custom-error reverts → 4xx so clients can
// tell a bad request from a retryable outage. ethers wraps the name.
export function classifyPcaRevert(msg: string): { status: number; error: string } | null {
  if (/\bInvalidAmount\b/.test(msg)) return { status: 400, error: 'InvalidAmount' };
  if (/\bZeroAgentAddress\b/.test(msg)) return { status: 400, error: 'ZeroAgentAddress' };
  if (/\bTokenTransferFailed\b/.test(msg)) return { status: 400, error: 'TokenTransferFailed' };
  if (/\bAgentAlreadyRegistered\b/.test(msg)) return { status: 409, error: 'AgentAlreadyRegistered' };
  if (/\bAgentNotRegistered\b/.test(msg)) return { status: 409, error: 'AgentNotRegistered' };
  if (/\bAgentCapReached\b/.test(msg)) return { status: 409, error: 'AgentCapReached' };
  if (/\bAccountExpired\b/.test(msg)) return { status: 409, error: 'AccountExpired' };
  if (/\bAccountAlreadyFullySettled\b/.test(msg)) return { status: 409, error: 'AccountAlreadyFullySettled' };
  // OT-RFC-51 primary-node reverts. `PrimaryNodeNotInShardingTable` is reachable
  // from POST /api/pca (createAccount validates a non-zero node against the
  // sharding table) → a bad-but-well-formed node id is a 400, not a 500. The
  // rest are setPrimaryNode-only (re-designation, not yet wired via the daemon)
  // but classified here so they map cleanly the moment that route lands.
  if (/\bPrimaryNodeNotInShardingTable\b/.test(msg)) return { status: 400, error: 'PrimaryNodeNotInShardingTable' };
  if (/\bZeroPrimaryNode\b/.test(msg)) return { status: 400, error: 'ZeroPrimaryNode' };
  if (/\bPrimaryNodeUnchanged\b/.test(msg)) return { status: 409, error: 'PrimaryNodeUnchanged' };
  if (/\bPrimaryNodeChangeRateLimited\b/.test(msg)) return { status: 409, error: 'PrimaryNodeChangeRateLimited' };
  // OZ v5 _requireOwned on an unminted NFT id → caller mistake, 404.
  // Legacy string-revert fallback for older OZ ERC721 builds.
  // `UnknownAccount`/`NoConvictionAccount` are the PublishingConviction-logic
  // forms (e.g. settle() forwards directly without _requireOwned); enrichEvmError
  // decodes the logic name into the message so this matches on the write paths.
  if (/\bERC721NonexistentToken\b/.test(msg) ||
      /\bUnknownAccount\b/.test(msg) || /\bNoConvictionAccount\b/.test(msg) ||
      /nonexistent token|owner query for nonexistent token|ERC721: invalid token ID/i.test(msg)) {
    return { status: 404, error: 'UnknownAccount' };
  }
  return null;
}

export function positiveAccountIdString(value: unknown): string | null {
  if (typeof value === 'bigint') return value > 0n ? value.toString() : null;
  if (typeof value === 'number') return Number.isSafeInteger(value) && value > 0 ? String(value) : null;
  if (typeof value === 'string' && /^[1-9]\d*$/.test(value)) return value;
  return null;
}

export function agentAlreadyRegisteredAccountIdFromError(err: any, msg: string): string | null {
  const args = err?.revert?.args;
  const named = positiveAccountIdString(args?.existingAccountId ?? args?.accountId);
  if (named) return named;
  if (Array.isArray(args)) {
    const positional = positiveAccountIdString(args[1]);
    if (positional) return positional;
  }
  const match = /\bAgentAlreadyRegistered\s*\([^,]+,\s*([0-9]+)\s*\)/.exec(msg);
  return match ? positiveAccountIdString(match[1]) : null;
}

function parseAccountId(idStr: string): bigint | null {
  if (!/^\d+$/.test(idStr)) return null;
  try {
    const id = BigInt(idStr);
    return id >= 0n ? id : null;
  } catch {
    return null;
  }
}

// OT-RFC-51: a PCA's committed TRAC funds the publishing factor P(t) of ONE
// node (`primaryNode`), seeded per-epoch over the lock. The value is that
// node's identityId (uint72). `0` is the contract's "no designated node"
// sentinel — but the daemon does not expose `setPrimaryNode`, so a PCA created
// here with node 0 would be permanently inert (it funds nobody and cannot be
// re-pointed). We therefore REQUIRE an explicit, non-zero node at creation.
export function parsePrimaryNode(raw: unknown): bigint | { error: string } {
  if (typeof raw === 'number') {
    // A uint72 identityId can exceed Number.MAX_SAFE_INTEGER. By the time we
    // see a JSON number, JSON.parse has ALREADY rounded it to the nearest
    // double — so String(raw)/BigInt() below would silently read a different
    // node. Only safe-integer numbers survive losslessly; larger ids must come
    // as strings.
    if (!Number.isSafeInteger(raw)) {
      return { error: 'primaryNode exceeds JSON safe-integer range — pass the node identityId as a string' };
    }
  } else if (typeof raw !== 'string') {
    return { error: 'primaryNode is required: the node identityId (uint72) this PCA allocates publishing to' };
  }
  const s = String(raw).trim();
  if (!/^\d+$/.test(s)) {
    return { error: 'primaryNode must be a positive integer node identityId' };
  }
  const parsed = parseUint72Decimal(s);
  if (!parsed.ok) {
    if (parsed.reason === 'range') {
      return { error: 'primaryNode exceeds the uint72 node identityId range' };
    }
    return {
      error: parsed.message
        ? `primaryNode parse error: ${parsed.message}`
        : 'primaryNode must be a positive integer node identityId',
    };
  }
  const id = parsed.value;
  if (id <= 0n) {
    return { error: 'primaryNode must be > 0 (0 designates no node; daemon-created PCAs must allocate to a node)' };
  }
  return id;
}

export function parseTokenAmount(raw: unknown, field: string): bigint | { error: string } {
  if (typeof raw !== 'string' && typeof raw !== 'number') {
    return { error: `${field} must be a decimal string of TRAC tokens` };
  }
  const s = String(raw).trim();
  if (!/^\d+(\.\d+)?$/.test(s)) {
    return { error: `${field} must be a positive decimal number of TRAC tokens` };
  }
  try {
    const wei = ethers.parseEther(s);
    if (wei <= 0n) return { error: `${field} must be > 0` };
    return wei;
  } catch (e: any) {
    return { error: `${field} parse error: ${e?.message ?? String(e)}` };
  }
}

export function serializeAccountInfo(
  accountId: bigint,
  info: V10PublishingConvictionAccountInfo,
  extra?: { primaryNode?: bigint | null; fundsThisNode?: boolean; owned?: boolean },
): Record<string, unknown> {
  return {
    accountId: accountId.toString(),
    owner: info.owner,
    committedTRAC: info.committedTRAC.toString(),
    committedTRACTrac: ethers.formatEther(info.committedTRAC),
    baseEpochAllowance: info.baseEpochAllowance.toString(),
    topUpBuffer: info.topUpBuffer.toString(),
    topUpBufferTrac: ethers.formatEther(info.topUpBuffer),
    createdAtEpoch: info.createdAtEpoch,
    expiresAtEpoch: info.expiresAtEpoch,
    createdAtTimestamp: info.createdAtTimestamp,
    expiresAtTimestamp: info.expiresAtTimestamp,
    discountBps: info.discountBps,
    agentCount: info.agentCount,
    lastSettledWindow: info.lastSettledWindow,
    fullySwept: info.fullySwept,
    // GAP-4/5 - present only on the extended read (S3 budget widget); omitted
    // (not zeroed) when absent so the UI can tell "unknown" from a real value.
    ...(info.primaryNode !== undefined ? { primaryNode: info.primaryNode.toString() } : {}),
    ...(info.lastPrimaryNodeChangeEpoch !== undefined ? { lastPrimaryNodeChangeEpoch: info.lastPrimaryNodeChangeEpoch } : {}),
    ...(info.remainingAllowance !== undefined
      ? { remainingAllowance: info.remainingAllowance.toString(), remainingAllowanceTrac: ethers.formatEther(info.remainingAllowance) }
      : {}),
    ...(info.currentEpoch !== undefined ? { currentEpoch: info.currentEpoch } : {}),
    // OT-RFC-51 node association: the node identityId this PCA funds.
    // `0` = unset. `fundsThisNode` is true when it equals this node's identity.
    ...(extra?.primaryNode != null ? { primaryNode: extra.primaryNode.toString() } : {}),
    ...(extra?.fundsThisNode !== undefined ? { fundsThisNode: extra.fundsThisNode } : {}),
    // Whether this PCA is owned (and thus manageable) by this node's wallets.
    ...(extra?.owned !== undefined ? { owned: extra.owned } : {}),
  };
}

export interface PcaRouteContext extends RequestContext {
  isOwnedByNode(owner: string): boolean;
  isNodeAdmin(): boolean;
  requireNodeAdmin(): boolean;
}

export function pcaRouteContext(ctx: RequestContext): PcaRouteContext {
  const { opWallets, authentication, res } = ctx;
  // The node can SERVER-MANAGE a PCA only when its ERC-721 owner is the daemon's
  // PRIMARY operational wallet (opWallets.wallets[0]) — that is the single signer
  // every server-side, bearer-token-driven PCA write is signed with. Admin keys
  // and secondary operational wallets cannot drive these writes (the chain
  // adapter holds only the primary signer for the PCA path), so flagging a PCA
  // they own as owned:true would light up a manage UI whose owner-gated writes
  // revert on-chain (ownerOf mismatch), not a clean 403. Ownership for the
  // wallet-connect (client-signed) path is resolved separately in the browser.
  const serverSignerAddr = opWallets.wallets[0]?.address.toLowerCase() ?? null;
  const isOwnedByNode = (owner: string): boolean =>
    serverSignerAddr != null && owner.toLowerCase() === serverSignerAddr;

  // PCA writes are signed with the daemon's OWNER EOA, so the on-chain
  // owner gate is satisfied by the daemon for every node-owned PCA — the
  // bearer token is the only caller gate. Creating/funding/re-pointing a PCA
  // or attaching a publishing agent are operator actions: require a node-level
  // admin token, not a per-agent (dkg_at_) token. Mirrors isNodeAdminCaller in
  // context-graph.ts. Reads and the permissionless `settle` are NOT gated.
  const isNodeAdmin = (): boolean => canAdministerNode(authentication);
  const requireNodeAdmin = (): boolean => {
    if (isNodeAdmin()) return true;
    jsonResponse(res, 403, {
      error: 'Node-admin token required (~/.dkg/auth.token) to manage Publishing Conviction Accounts; agent-scoped tokens cannot drive owner-signed PCA writes.',
    });
    return false;
  };

  return { ...ctx, isOwnedByNode, isNodeAdmin, requireNodeAdmin };
}

/** The common outage boundary; deterministic route-specific reverts stay local. */
export function respondCommonPcaError(res: RequestContext['res'], error: unknown, message: string): boolean {
  if (isNoChain(message) || isPcaUnavailable(error, message)) {
    jsonResponse(res, 503, FEATURE_UNAVAILABLE_503);
    return true;
  }
  return respondIfChainRpcTransportError(res, error);
}

export function requirePcaCapability(res: RequestContext['res'], available: boolean): boolean {
  if (available) return true;
  jsonResponse(res, 503, FEATURE_UNAVAILABLE_503);
  return false;
}

export function parseAccountIdParam(res: RequestContext['res'], value: string, separator = '—'): bigint | null {
  const id = parseAccountId(value);
  if (id === null) jsonResponse(res, 400, { error: `Invalid accountId ${separator} must be a non-negative integer` });
  return id;
}
