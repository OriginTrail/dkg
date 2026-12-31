// SPDX-License-Identifier: Apache-2.0
import { workingMemoryIdentityRule } from '@origintrail-official/dkg-core';
import type { AssertionHistoryDescriptor, DKGAgent } from './dkg-agent.js';
import {
  admitContextGraphReadCaller,
  contextGraphReadAuthorityDependencyOf,
  type ContextGraphCallerReadAdmission,
  unavailableContextGraphReadAuthorityDecision,
} from './context-graph-read-authority.js';
import { denyUnheldContextGraphRead } from './unheld-context-graph-read.js';

const AGENT_NUMBER_RE = /^0x[0-9a-fA-F]{40}:[0-9]+$/;

/** Read-only compact aliases also remain valid literal names on mutation paths. */
export function classifyKaIdentifier(
  seg: string,
  opts: { includeCompact?: boolean } = {},
): { kind: 'kaId'; kaId: bigint } | { kind: 'name' } {
  if (seg.startsWith('did:dkg:')) {
    const idPart = seg.slice(seg.lastIndexOf('/') + 1);
    if (/^[0-9]+$/.test(idPart)) {
      try {
        const numericId = BigInt(idPart);
        if (numericId <= ((1n << 96n) - 1n)) {
          const withoutId = seg.slice(0, seg.lastIndexOf('/'));
          const authorPart = withoutId.slice(withoutId.lastIndexOf('/') + 1);
          if (/^0x[0-9a-fA-F]{40}$/.test(authorPart)) {
            return { kind: 'kaId', kaId: (BigInt(authorPart) << 96n) | numericId };
          }
        }
        return { kind: 'kaId', kaId: numericId };
      } catch { /* preserve a non-identifier as a literal name */ }
    }
    return { kind: 'name' };
  }
  if ((opts.includeCompact ?? true) && AGENT_NUMBER_RE.test(seg)) {
    const [agentHex, numberStr] = seg.split(':');
    try {
      return { kind: 'kaId', kaId: (BigInt(agentHex) << 96n) | BigInt(numberStr) };
    } catch { /* preserve a non-identifier as a literal name */ }
  }
  return { kind: 'name' };
}

export interface KnowledgeAssetReadTarget {
  readonly kind: 'name' | 'kaId';
  readonly cg: string;
  readonly subGraphName?: string;
  readonly agentAddress?: string;
  readonly name: string;
  readonly descriptor: AssertionHistoryDescriptor | null;
}

/** Literal targets have already been normalized by their owning caller. */
export type KnowledgeAssetReadInput = {
  cg: string;
  name: string;
  subGraphName?: string;
  agentAddress?: string;
  layer?: string;
} & (
  | { kind: 'literal'; lookup: 'none' }
  | { kind: 'identifier'; lookup: 'descriptor' | 'quads' }
);

export interface KnowledgeAssetReadOptions {
  callerAgentAddress?: string;
  /** The caller administers the node and may name the drafts of any agent on it. */
  readsEveryDraft?: boolean;
  signal?: AbortSignal;
}

export type KnowledgeAssetReadResolution =
  | (Extract<ContextGraphCallerReadAdmission, { outcome: 'admitted' }> & { readonly target: KnowledgeAssetReadTarget })
  | (Exclude<ContextGraphCallerReadAdmission, { outcome: 'admitted' }> & { readonly target: null });

/** KA admission, author lanes and literal-before-alias precedence have one owner. */
export async function resolveKnowledgeAssetRead(
  agent: DKGAgent,
  input: KnowledgeAssetReadInput,
  options: KnowledgeAssetReadOptions,
): Promise<KnowledgeAssetReadResolution> {
  const { callerAgentAddress: caller, signal } = options;
  const { cg, name } = input;
  signal?.throwIfAborted();
  // A context graph this node holds nothing of is refused as a private one the caller may not read.
  let decision = await denyUnheldContextGraphRead(agent, cg,
    await agent.resolveContextGraphReadAuthority(cg, { callerAgentAddress: caller, signal }), { accessDenied: 'error', signal });
  signal?.throwIfAborted();
  const { identifier, readLiteral, resolveTarget } = createKnowledgeAssetTargetLookup(agent, input, signal);
  const { agentAddress } = input;
  const ownIdentifier = identifier.kind === 'name' || (agentAddress !== undefined
    && (identifier.kaId >> 96n) === BigInt(agentAddress));
  if (decision.outcome === 'allowed' && decision.source === 'legacy-local' && decision.grantScope === 'node'
    && caller !== undefined && agentAddress?.toLowerCase() === caller.toLowerCase()
    && (input.layer === undefined || input.layer === 'wm') && (ownIdentifier || AGENT_NUMBER_RE.test(name))) {
    try {
      const local = await agent.isLocalFirstUnregisteredContextGraph(cg);
      signal?.throwIfAborted();
      if (local) {
        const meta = await agent.getCgMeta(cg, { signal });
        signal?.throwIfAborted();
        const curator = await agent.getContextGraphCurator(cg, { signal });
        signal?.throwIfAborted();
        if (!meta.revokedAgents.some(address => address.toLowerCase() === caller.toLowerCase())
          && agent.curatorDidMatchesChecksumAgent(curator ?? undefined, caller)) {
          // Only an actual caller-lane lifecycle can turn a foreign alias into
          // a literal draft. An explicitly literal target needs no alias lifecycle.
          const literalAdmitted = ownIdentifier || await readLiteral() !== null;
          signal?.throwIfAborted();
          if (literalAdmitted) decision = { ...decision, grantScope: 'caller', reason: 'local-curator-draft' };
        }
      }
    } catch (error) {
      signal?.throwIfAborted();
      return { outcome: 'unavailable', decision: unavailableContextGraphReadAuthorityDecision(
        'legacy-local', 'draft-provenance-unavailable', contextGraphReadAuthorityDependencyOf(error),
      ), target: null };
    }
  }
  const admission = admitContextGraphReadCaller(decision, caller);
  if (admission.outcome !== 'admitted') return { ...admission, target: null };
  if (caller === undefined || options.readsEveryDraft) return { ...admission, target: await resolveTarget() };
  // A draft is read by its own agent. The address alone decides, before any lookup of the asset.
  const readsDraft = input.layer === 'wm' || input.lookup === 'quads';
  if (readsDraft && agentAddress !== undefined && !isSameLocalAgent(agent, agentAddress, caller)) {
    return { outcome: 'refused', decision: admission.decision, target: null };
  }
  const target = await resolveTarget();
  const { descriptor } = target;
  if (!descriptor) return { ...admission, target };
  // A name is looked up among the assets of one agent; a number names its own.
  const author = (target.kind === 'name' ? agentAddress : undefined) ?? descriptor.agentAddress;
  if (isSameLocalAgent(agent, author, caller)
    || (!readsDraft && isSharedOrPublished(descriptor))) return { ...admission, target };
  // For everybody else a draft has the answer of a name that is not there.
  return { ...admission, target: { ...target, name, descriptor: null } };
}

/** One agent in any letter case; the default agent also under the node's peer ID. */
function isSameLocalAgent(agent: DKGAgent, left: string, right: string): boolean {
  const { ownerOf } = workingMemoryIdentityRule({ defaultAgentAddress: agent.getDefaultAgentAddress?.(), peerId: agent.peerId });
  const owner = ownerOf(left);
  return owner !== undefined && owner === ownerOf(right);
}

function isSharedOrPublished(descriptor: AssertionHistoryDescriptor): boolean {
  return descriptor.status === 'swm-shared' || descriptor.status === 'vm-confirmed';
}

/** Resource lookup only; transport callers own any operator authorization. */
export async function resolveKnowledgeAssetReadTarget(
  agent: DKGAgent,
  input: KnowledgeAssetReadInput,
  options: { signal?: AbortSignal } = {},
): Promise<KnowledgeAssetReadTarget> {
  options.signal?.throwIfAborted();
  return createKnowledgeAssetTargetLookup(agent, input, options.signal).resolveTarget();
}

function createKnowledgeAssetTargetLookup(
  agent: DKGAgent,
  input: KnowledgeAssetReadInput,
  signal?: AbortSignal,
) {
  const { cg, name, subGraphName, agentAddress } = input;
  const identifier = input.kind === 'literal' ? { kind: 'name' as const } : classifyKaIdentifier(name);
  let literalLookup: Promise<AssertionHistoryDescriptor | null> | undefined;
  const readLiteral = () => literalLookup ??= agent.assertion.history(cg, name, {
    agentAddress, subGraphName, ...(signal ? { signal } : {}),
  });
  const resolveTarget = async (): Promise<KnowledgeAssetReadTarget> => {
    const target: KnowledgeAssetReadTarget = { kind: identifier.kind, cg, name, subGraphName, agentAddress, descriptor: null };
    if (input.lookup === 'none' || (identifier.kind === 'name' && input.lookup === 'quads')) return target;
    let descriptor: AssertionHistoryDescriptor | null;
    if (identifier.kind === 'kaId') {
      const literal = AGENT_NUMBER_RE.test(name) ? await readLiteral() : null;
      signal?.throwIfAborted();
      descriptor = literal ?? await agent.assertion.resolveByKaId?.(cg, identifier.kaId, {
        subGraphName, ...(signal ? { signal } : {}),
      }) ?? null;
    } else {
      descriptor = await readLiteral();
    }
    signal?.throwIfAborted();
    return { ...target, name: descriptor?.name ?? name, descriptor };
  };
  return { identifier, readLiteral, resolveTarget };
}
