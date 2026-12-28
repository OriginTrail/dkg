// SPDX-License-Identifier: Apache-2.0
import { ethers } from 'ethers';
import { jsonResponse, readBody, SMALL_BODY_BYTES, sanitizeRpcMessage } from '../http-utils.js';
import { pcaConfirmationToWire, type RegisterPcaAgentResponse } from '../../pca-confirmation-wire.js';
import { ZERO, PCA_RPC_PROXY_PATH, FEATURE_UNAVAILABLE_503, safeParseJson, walletRpcUrlsForResponse, handlePcaRpcBody, isOwnerRevert, classifyPcaRevert, positiveAccountIdString, agentAlreadyRegisteredAccountIdFromError, parsePrimaryNode, parseTokenAmount, serializeAccountInfo, parseAccountIdParam, respondCommonPcaError, requirePcaCapability, type PcaRouteContext } from './pca-route-helpers.js';

export async function listPcaAccounts(ctx: PcaRouteContext): Promise<void> {
  const { res, agent } = ctx;
  try {
    const list = await agent.listNodePublishingConvictionAccounts();
    if (list === null) return jsonResponse(res, 503, FEATURE_UNAVAILABLE_503);
    return jsonResponse(res, 200, {
      accounts: list.map((a) =>
        serializeAccountInfo(a.accountId, a.info, {
          primaryNode: a.primaryNode,
          fundsThisNode: a.fundsThisNode,
          owned: true, // the list enumerates accounts owned by this node's wallet
        }),
      ),
    });
  } catch (err: any) {
    const msg = err?.message ?? String(err);
    if (respondCommonPcaError(res, err, msg)) return;
    return jsonResponse(res, 500, {
      error: `listNodePublishingConvictionAccounts failed: ${msg}`,
    });
  }
}

export async function createPcaAccount(ctx: PcaRouteContext): Promise<void> {
  const { req, res, agent, requireNodeAdmin } = ctx;
  if (!requireNodeAdmin()) return;
  const body = await readBody(req, SMALL_BODY_BYTES);
  const parsed = safeParseJson(body);
  if (!parsed.ok) return jsonResponse(res, 400, { error: parsed.error });
  const { tokens, primaryNode } = parsed.value ?? {};
  const amount = parseTokenAmount(tokens, 'tokens');
  if (typeof amount !== 'bigint') return jsonResponse(res, 400, amount);
  const node = parsePrimaryNode(primaryNode);
  if (typeof node !== 'bigint') return jsonResponse(res, 400, node);
  try {
    const result = await agent.createPublishingConvictionAccount(amount, node);
    if (result === null) return jsonResponse(res, 503, FEATURE_UNAVAILABLE_503);
    return jsonResponse(res, 200, {
      accountId: result.accountId.toString(),
      txHash: result.hash,
      blockNumber: result.blockNumber,
      committedTokens: ethers.formatEther(amount),
    });
  } catch (err: any) {
    const msg = err?.message ?? String(err);
    if (respondCommonPcaError(res, err, msg)) return;
    const revert = classifyPcaRevert(msg);
    if (revert) return jsonResponse(res, revert.status, { error: revert.error });
    return jsonResponse(res, 500, {
      error: `createPublishingConvictionAccount failed: ${msg}`,
    });
  }
}

export async function registerPcaAgent(ctx: PcaRouteContext): Promise<void> {
  const { req, res, agent, path, requireNodeAdmin } = ctx;
  if (!requireNodeAdmin()) return;
  const idStr = decodeURIComponent(path.split('/')[3] ?? '');
  const accountId = parseAccountIdParam(res, idStr);
  if (accountId === null) return;
  const body = await readBody(req, SMALL_BODY_BYTES);
  const parsed = safeParseJson(body);
  if (!parsed.ok) return jsonResponse(res, 400, { error: parsed.error });
  const { agent: agentAddr } = parsed.value ?? {};
  if (typeof agentAddr !== 'string' || !ethers.isAddress(agentAddr)) {
    return jsonResponse(res, 400, { error: 'agent must be a valid 0x-prefixed EVM address' });
  }
  // Fast-reject zero address before any RPC; ZeroAgentAddress→400 in
  // classifyPcaRevert remains as defense-in-depth.
  if (agentAddr.toLowerCase() === ZERO) {
    return jsonResponse(res, 400, { error: 'agent must not be the zero address' });
  }
  try {
    // Register on-chain, then best-effort confirm. Like its sibling PCA routes,
    // this handler orchestrates the agent-facade calls inline and owns input
    // validation + chain-error classification (the catch below):
    //   - null       ⟹ the chain adapter exposes no PCA surface (503).
    //   - success:false ⟹ the tx mined but reverted — never a registration (502).
    const result = await agent.registerPublishingConvictionAgent(accountId, agentAddr);
    if (result === null) return jsonResponse(res, 503, FEATURE_UNAVAILABLE_503);
    if (result.success === false) {
      return jsonResponse(res, 502, { error: 'PCA agent registration transaction was mined but did not succeed on-chain' });
    }
    // Advisory on-chain confirmation of the just-mined registration — refines
    // the wire `{ verified, adapterSupported }` but NEVER flips the
    // authoritative `registered:true` from the mined receipt.
    const confirmation = await agent.confirmPublishingConvictionAgentRegistration(accountId, agentAddr);
    const body: RegisterPcaAgentResponse = {
      accountId: accountId.toString(),
      agent: agentAddr,
      registered: true,
      ...pcaConfirmationToWire(confirmation),
      txHash: result.hash,
      blockNumber: result.blockNumber,
    };
    return jsonResponse(res, 200, body);
  } catch (err: any) {
    const msg = err?.message ?? String(err);
    if (respondCommonPcaError(res, err, msg)) return;
    if (isOwnerRevert(msg)) {
      return jsonResponse(res, 403, {
        error: 'NotAccountOwner — daemon EOA is not the PCA owner',
        accountId: idStr,
      });
    }
    const revert = classifyPcaRevert(msg);
    if (revert) {
      if (revert.error === 'AgentAlreadyRegistered') {
        const body: { error: string; accountId: string; existingAccountId?: string } = {
          error: revert.error,
          accountId: idStr,
        };
        const existingFromError = agentAlreadyRegisteredAccountIdFromError(err, msg);
        if (existingFromError) {
          body.existingAccountId = existingFromError;
        } else {
          try {
            const lookup = (agent as any).getConvictionAgentAccountId;
            if (typeof lookup === 'function') {
              const existing = positiveAccountIdString(await lookup.call(agent, agentAddr));
              if (existing) body.existingAccountId = existing;
            }
          } catch {
            // Preserve the deterministic 409 even when the best-effort reverse lookup flakes.
          }
        }
        return jsonResponse(res, revert.status, body);
      }
      return jsonResponse(res, revert.status, { error: revert.error, accountId: idStr });
    }
    return jsonResponse(res, 500, { error: `registerPublishingConvictionAgent failed: ${msg}` });
  }
}

export async function deregisterPcaAgent(ctx: PcaRouteContext): Promise<void> {
  const { res, agent, path, requireNodeAdmin } = ctx;
  if (!requireNodeAdmin()) return;
  const parts = path.split('/');
  const idStr = decodeURIComponent(parts[3] ?? '');
  const agentAddr = decodeURIComponent(parts[5] ?? '');
  const accountId = parseAccountIdParam(res, idStr);
  if (accountId === null) return;
  if (!ethers.isAddress(agentAddr)) {
    return jsonResponse(res, 400, { error: 'agent must be a valid 0x-prefixed EVM address' });
  }
  // Fast-reject zero address before any RPC; ZeroAgentAddress→400 in
  // classifyPcaRevert remains as defense-in-depth.
  if (agentAddr.toLowerCase() === ZERO) {
    return jsonResponse(res, 400, { error: 'agent must not be the zero address' });
  }
  try {
    const result = await agent.deregisterPublishingConvictionAgent(accountId, agentAddr);
    if (result === null) return jsonResponse(res, 503, FEATURE_UNAVAILABLE_503);
    return jsonResponse(res, 200, {
      accountId: idStr,
      agent: agentAddr,
      deregistered: true,
      txHash: result.hash,
      blockNumber: result.blockNumber,
    });
  } catch (err: any) {
    const msg = err?.message ?? String(err);
    if (respondCommonPcaError(res, err, msg)) return;
    if (isOwnerRevert(msg)) {
      return jsonResponse(res, 403, {
        error: 'NotAccountOwner — daemon EOA is not the PCA owner',
        accountId: idStr,
      });
    }
    const revert = classifyPcaRevert(msg);
    if (revert) return jsonResponse(res, revert.status, { error: revert.error, accountId: idStr });
    return jsonResponse(res, 500, { error: `deregisterPublishingConvictionAgent failed: ${msg}` });
  }
}

export async function fundPcaAccount(ctx: PcaRouteContext): Promise<void> {
  const { req, res, agent, path, requireNodeAdmin } = ctx;
  if (!requireNodeAdmin()) return;
  const idStr = decodeURIComponent(path.split('/')[3] ?? '');
  const accountId = parseAccountIdParam(res, idStr);
  if (accountId === null) return;
  const body = await readBody(req, SMALL_BODY_BYTES);
  const parsed = safeParseJson(body);
  if (!parsed.ok) return jsonResponse(res, 400, { error: parsed.error });
  const { tokens } = parsed.value ?? {};
  const amount = parseTokenAmount(tokens, 'tokens');
  if (typeof amount !== 'bigint') return jsonResponse(res, 400, amount);
  try {
    const result = await agent.topUpPublishingConvictionAccount(accountId, amount);
    if (result === null) return jsonResponse(res, 503, FEATURE_UNAVAILABLE_503);
    return jsonResponse(res, 200, {
      accountId: idStr,
      addedTokens: ethers.formatEther(amount),
      txHash: result.hash,
      blockNumber: result.blockNumber,
    });
  } catch (err: any) {
    const msg = err?.message ?? String(err);
    if (respondCommonPcaError(res, err, msg)) return;
    if (isOwnerRevert(msg)) {
      return jsonResponse(res, 403, {
        error: 'NotAccountOwner — daemon EOA is not the PCA owner',
        accountId: idStr,
      });
    }
    const revert = classifyPcaRevert(msg);
    if (revert) return jsonResponse(res, revert.status, { error: revert.error, accountId: idStr });
    return jsonResponse(res, 500, { error: `topUpPublishingConvictionAccount failed: ${msg}` });
  }
}

export async function settlePcaAccount(ctx: PcaRouteContext): Promise<void> {
  const { res, agent, path } = ctx;
  const idStr = decodeURIComponent(path.split('/')[3] ?? '');
  const accountId = parseAccountIdParam(res, idStr);
  if (accountId === null) return;
  try {
    const result = await agent.settlePublishingConvictionAccount(accountId);
    if (result === null) return jsonResponse(res, 503, FEATURE_UNAVAILABLE_503);
    return jsonResponse(res, 200, {
      accountId: idStr,
      settled: true,
      txHash: result.hash,
      blockNumber: result.blockNumber,
    });
  } catch (err: any) {
    const msg = err?.message ?? String(err);
    if (respondCommonPcaError(res, err, msg)) return;
    const revert = classifyPcaRevert(msg);
    if (revert) return jsonResponse(res, revert.status, { error: revert.error, accountId: idStr });
    return jsonResponse(res, 500, { error: `settlePublishingConvictionAccount failed: ${msg}` });
  }
}

export async function setPcaPrimaryNode(ctx: PcaRouteContext): Promise<void> {
  const { req, res, agent, path, requireNodeAdmin } = ctx;
  if (!requireNodeAdmin()) return;
  const idStr = decodeURIComponent(path.split('/')[3] ?? '');
  const accountId = parseAccountIdParam(res, idStr);
  if (accountId === null) return;
  const body = await readBody(req, SMALL_BODY_BYTES);
  const parsed = safeParseJson(body);
  if (!parsed.ok) return jsonResponse(res, 400, { error: parsed.error });
  const node = parsePrimaryNode((parsed.value ?? {}).node);
  if (typeof node !== 'bigint') return jsonResponse(res, 400, node);
  try {
    const result = await agent.setPublishingConvictionPrimaryNode(accountId, node);
    if (result === null) return jsonResponse(res, 503, FEATURE_UNAVAILABLE_503);
    return jsonResponse(res, 200, {
      accountId: idStr,
      primaryNode: node.toString(),
      txHash: result.hash,
      blockNumber: result.blockNumber,
    });
  } catch (err: any) {
    const msg = err?.message ?? String(err);
    if (respondCommonPcaError(res, err, msg)) return;
    if (isOwnerRevert(msg)) {
      return jsonResponse(res, 403, {
        error: 'NotAccountOwner — daemon EOA is not the PCA owner',
        accountId: idStr,
      });
    }
    const revert = classifyPcaRevert(msg);
    if (revert) return jsonResponse(res, revert.status, { error: revert.error, accountId: idStr });
    return jsonResponse(res, 500, { error: `setPublishingConvictionPrimaryNode failed: ${msg}` });
  }
}

export async function lookupPcaAgent(ctx: PcaRouteContext): Promise<void> {
  const { res, agent, path } = ctx;
  const addr = decodeURIComponent(path.split('/')[4] ?? '');
  if (!ethers.isAddress(addr)) {
    return jsonResponse(res, 400, { error: 'address must be a valid 0x-prefixed EVM address' });
  }
  if (!requirePcaCapability(res, agent.supportsPublishingConvictionNft)) return;
  try {
    const accountId = await agent.getConvictionAgentAccountId(addr, { strict: true });
    if (accountId === null) return jsonResponse(res, 503, FEATURE_UNAVAILABLE_503);
    return jsonResponse(res, 200, {
      agent: ethers.getAddress(addr),
      accountId: accountId > 0n ? accountId.toString() : null,
    });
  } catch (err: any) {
    const msg = err?.message ?? String(err);
    if (respondCommonPcaError(res, err, msg)) return;
    if (err?.code === 'CALL_EXCEPTION') {
      return jsonResponse(res, 503, {
        error: 'PCA agent lookup temporarily unavailable - chain read failed',
        code: 'PCA_LOOKUP_READ_FAILED',
      });
    }
    return jsonResponse(res, 500, {
      error: `getConvictionAgentAccountId failed: ${msg}`,
    });
  }
}

export async function listPcaAgents(ctx: PcaRouteContext): Promise<void> {
  const { res, agent, path } = ctx;
  const idStr = decodeURIComponent(path.split('/')[3] ?? '');
  const accountId = parseAccountIdParam(res, idStr, '-');
  if (accountId === null) return;
  try {
    const info = await agent.getPublishingConvictionAccountInfo(accountId);
    if (info === null) {
      if (!agent.supportsPublishingConvictionNft) {
        return jsonResponse(res, 503, FEATURE_UNAVAILABLE_503);
      }
      return jsonResponse(res, 404, { error: `Unknown PCA accountId ${idStr}` });
    }
    const agents = await agent.getPublishingConvictionAgents(accountId);
    if (agents === null) return jsonResponse(res, 503, FEATURE_UNAVAILABLE_503);
    return jsonResponse(res, 200, { accountId: idStr, agents });
  } catch (err: any) {
    const msg = err?.message ?? String(err);
    if (respondCommonPcaError(res, err, msg)) return;
    if (err?.code === 'CALL_EXCEPTION') {
      return jsonResponse(res, 503, {
        error: 'PCA agent enumeration temporarily unavailable - chain read failed',
        code: 'PCA_LOOKUP_READ_FAILED',
      });
    }
    const revert = classifyPcaRevert(msg);
    if (revert) return jsonResponse(res, revert.status, { error: revert.error, accountId: idStr });
    return jsonResponse(res, 500, {
      error: `getPublishingConvictionAgents failed: ${msg}`,
    });
  }
}

export async function listRelatedPcaAccounts(ctx: PcaRouteContext): Promise<void> {
  const { res, agent } = ctx;
  if (!requirePcaCapability(res, agent.supportsPublishingConvictionNft)) return;
  const wallets = ctx.opWallets.wallets.map((wallet) => wallet.address);
  try {
    const accounts = await agent.listPublishingConvictionAccountsForWallets(wallets);
    if (accounts === null) return jsonResponse(res, 503, FEATURE_UNAVAILABLE_503);
    const hydrate = ctx.url.searchParams.get('hydrate') === '1';
    if (!hydrate) {
      return jsonResponse(res, 200, {
        accounts: accounts.map((account) => ({
          accountId: account.accountId.toString(),
          relation: account.relation,
        })),
      });
    }

    const hydrated: Array<Record<string, unknown>> = [];
    for (const account of accounts) {
      const entry: Record<string, unknown> = {
        accountId: account.accountId.toString(),
        relation: account.relation,
      };
      try {
        const info = await agent.getPublishingConvictionAccountInfo(account.accountId);
        if (info) Object.assign(entry, serializeAccountInfo(account.accountId, info));
      } catch {
        // Per-account hydration is best-effort; the relation row is still useful.
      }
      hydrated.push(entry);
    }
    return jsonResponse(res, 200, { accounts: hydrated });
  } catch (err: any) {
    const msg = err?.message ?? String(err);
    if (respondCommonPcaError(res, err, msg)) return;
    if (err?.code === 'CALL_EXCEPTION') {
      return jsonResponse(res, 503, {
        error: 'PCA enumeration temporarily unavailable - chain read failed',
        code: 'PCA_LOOKUP_READ_FAILED',
      });
    }
    return jsonResponse(res, 500, {
      error: `listPublishingConvictionAccountsForWallets failed: ${msg}`,
    });
  }
}

export async function listPcaDesignatableNodes(ctx: PcaRouteContext): Promise<void> {
  const { res, agent } = ctx;
  if (!requirePcaCapability(res, agent.supportsPublishingConvictionNft)) return;
  const fresh = ctx.url.searchParams.get('fresh') === '1';
  try {
    const nodes = await agent.listDesignatableNodes({ fresh });
    if (nodes === null) return jsonResponse(res, 503, FEATURE_UNAVAILABLE_503);
    return jsonResponse(res, 200, {
      nodes: nodes.map((node) => ({
        nodeId: node.nodeId,
        identityId: node.identityId.toString(),
        ask: node.ask.toString(),
        stake: node.stake.toString(),
      })),
      total: nodes.length,
    });
  } catch (err: any) {
    const msg = err?.message ?? String(err);
    if (respondCommonPcaError(res, err, msg)) return;
    if (err?.code === 'CALL_EXCEPTION' || err?.code === 'BAD_DATA') {
      return jsonResponse(res, 503, {
        error: 'Designatable-node list temporarily unavailable - sharding-table read failed',
        code: 'SHARDING_TABLE_READ_FAILED',
      });
    }
    return jsonResponse(res, 500, {
      error: `listDesignatableNodes failed: ${msg}`,
    });
  }
}

export async function getPcaContracts(ctx: PcaRouteContext): Promise<void> {
  const { res, agent } = ctx;
  if (!requirePcaCapability(res, agent.supportsPublishingConvictionNft && agent.supportsPublishingConvictionRpc)) return;
  try {
    const contracts = await agent.getPublishingConvictionContracts();
    if (contracts === null) return jsonResponse(res, 503, FEATURE_UNAVAILABLE_503);
    return jsonResponse(res, 200, {
      ...contracts,
      rpcUrls: [PCA_RPC_PROXY_PATH],
      walletRpcUrls: walletRpcUrlsForResponse(contracts),
    });
  } catch (err: any) {
    const msg = err?.message ?? String(err);
    if (respondCommonPcaError(res, err, msg)) return;
    // A CALL_EXCEPTION/BAD_DATA here is an address-resolution read failure (the
    // adapter may Hub-read) → 503 retryable with a DEDICATED code, NOT a 500 a
    // browser bootstrap would treat as terminal.
    if (err?.code === 'CALL_EXCEPTION' || err?.code === 'BAD_DATA') {
      return jsonResponse(res, 503, {
        error: 'PCA contract addresses temporarily unavailable — chain read failed',
        code: 'CONTRACTS_READ_FAILED',
      });
    }
    return jsonResponse(res, 500, {
      error: `getPublishingConvictionContracts failed: ${sanitizeRpcMessage(msg)}`,
    });
  }
}

export async function proxyPcaRpc(ctx: PcaRouteContext): Promise<void> {
  const { req, res, agent } = ctx;
  if (!requirePcaCapability(res, agent.supportsPublishingConvictionNft && agent.supportsPublishingConvictionRpc)) return;
  const body = await readBody(req, SMALL_BODY_BYTES);
  const result = await handlePcaRpcBody(agent, body);
  return jsonResponse(res, result.status, result.body);
}

export async function getPcaAccount(ctx: PcaRouteContext): Promise<void> {
  const { res, agent, path, isOwnedByNode } = ctx;
  const idStr = decodeURIComponent(path.split('/')[3] ?? '');
  const accountId = parseAccountIdParam(res, idStr);
  if (accountId === null) return;
  try {
    const extended = ctx.url.searchParams.get('extended') === '1';
    const info = await agent.getPublishingConvictionAccountInfo(accountId, { extended });
    if (info === null) {
      // null = view absent OR account missing; the facade capability
      // signal disambiguates (no chain surface → 503, else genuine 404).
      if (!agent.supportsPublishingConvictionNft) {
        return jsonResponse(res, 503, FEATURE_UNAVAILABLE_503);
      }
      return jsonResponse(res, 404, { error: `Unknown PCA accountId ${idStr}` });
    }
    // OT-RFC-51 node association — a separate read (getAccountInfo omits it).
    // Best-effort: a probe failure must not 500 the snapshot.
    let primaryNode: bigint | null = null;
    try {
      primaryNode = await agent.getConvictionPrimaryNode(accountId);
    } catch {
      primaryNode = null;
    }
    // Annotate fundsThisNode + owned so the UI can highlight the association
    // and disable owner-gated actions for accounts owned elsewhere — this is
    // the lookup-by-id path, which is exactly the cross-owner case.
    let fundsThisNode: boolean | undefined;
    try {
      const myIdentity = await agent.getNodeIdentityId();
      if (primaryNode != null) fundsThisNode = myIdentity !== 0n && primaryNode === myIdentity;
    } catch {
      fundsThisNode = undefined;
    }
    const probedKey = ctx.url.searchParams.get('key');
    const result: Record<string, unknown> = serializeAccountInfo(accountId, info, {
      primaryNode,
      fundsThisNode,
      owned: isOwnedByNode(info.owner),
    });
    if (probedKey) {
      if (!ethers.isAddress(probedKey)) {
        result.probedKey = { key: probedKey, error: 'invalid EVM address' };
      } else {
        const isAgent = await agent.isPublishingConvictionAgent(accountId, probedKey);
        result.probedKey = {
          key: probedKey,
          registered: isAgent === true,
          adapterSupported: isAgent !== null,
        };
      }
    }
    return jsonResponse(res, 200, result);
  } catch (err: any) {
    const msg = err?.message ?? String(err);
    if (respondCommonPcaError(res, err, msg)) return;
    // A CALL_EXCEPTION on the `isAgent` probe is a read failure (the view
    // returns false for a normal not-approved wallet), so it must stay
    // inconclusive instead of becoming `registered:false`.
    if (err?.code === 'CALL_EXCEPTION') {
      return jsonResponse(res, 503, {
        error: 'PCA agent probe temporarily unavailable — chain read failed',
        code: 'PCA_LOOKUP_READ_FAILED',
      });
    }
    return jsonResponse(res, 500, {
      error: `getPublishingConvictionAccountInfo failed: ${msg}`,
    });
  }
}
