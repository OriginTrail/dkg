// SPDX-License-Identifier: Apache-2.0
import {
  contextGraphAssertionUri, contextGraphSharedMemoryUri, contextGraphVerifiableMemoryUri,
  contextGraphLayerUriCandidates, contextGraphLayerPrefixCandidates, contextGraphAssertionPrefixCandidates,
  contextGraphSubGraphUri, MemoryLayer, REMOVED_VIEWS, type GetView, type TrustLevel,
} from '@origintrail-official/dkg-core';
import { assertValidViewMinTrust } from './view-dataset-plan.js';

/**
 * Result of resolving a V10 GET view to concrete graph targets.
 */
export interface ViewResolution {
  /** Exact named-graph URIs to query directly. */
  graphs: string[];
  /**
   * Graph URI prefixes — the engine discovers all named graphs matching
   * each prefix and unions the results. Used for working-memory (multiple
   * assertions) and verifiable-memory (multiple quorum graphs).
   */
  graphPrefixes: string[];
}

/**
 * Resolves a V10 GetView + context graph ID to the named-graph URIs (or
 * prefixes) that the query engine should target.
 *
 * Spec reference: §12 GET — Declared State Views.
 *
 * Trust-level semantics for `verifiable-memory`: graph scope is not a trust
 * signal. The root graph and `/_verifiable_memory/*` graphs are candidates;
 * `minTrust` is enforced by explicit writer-side `dkg:trustLevel` metadata.
 */
export function resolveViewGraphs(
  view: GetView,
  contextGraphId: string,
  opts?: {
    agentAddress?: string;
    /** Same-identity WM namespace aliases — see QueryOptions.agentAddressAliases. */
    agentAddressAliases?: string[];
    verifiedGraph?: string;
    assertionName?: string;
    /** Resolved KA number for single-graph by-name reads under the uniform layout. */
    kaNumber?: bigint;
    /** Spec §12/§14 trust-gradient filter. Enforced after graph resolution. */
    minTrust?: TrustLevel;
    /**
     * GH #184 — when set, the view is scoped to this registered sub-graph: the
     * uniform layout stores sub-graph layer data at `…/{sub}/{slug}/…`, so the
     * per-layer prefixes below gain the `/{sub}` segment.
     */
    subGraphName?: string;
  },
): ViewResolution {
  if (REMOVED_VIEWS.includes(view as string)) {
    throw new Error(
      `View '${view}' was removed in V10. Use 'verifiable-memory' for on-chain anchored data. ` +
      `See migration guide for details.`,
    );
  }
  // GH #184 — sub-graph segment threaded into every per-layer prefix/graph.
  const sg = opts?.subGraphName ? `/${opts.subGraphName}` : '';
  switch (view) {
    case 'working-memory': {
      if (!opts?.agentAddress) {
        throw new Error('agentAddress is required for the working-memory view');
      }
      // Uniform layout: WM data is in `…[/{sub}]/_working_memory/{addr}/{number}`. A
      // by-name read STAYS a single-graph read (no sibling-assertion leak); the caller
      // resolves name→number and passes opts.kaNumber, falling back to the legacy
      // name-keyed graph. Both single-graph URIs mirror the writer
      // (`DKGPublisher.wmGraphUri`), including the sub-graph segment — without it a
      // `subGraphName` + `assertionName` read targets the ROOT assertion graph and
      // misses sub-graph assertions (Codex review on PR #1132).
      if (opts.assertionName) {
        if (opts.kaNumber !== undefined) {
          return {
            graphs: contextGraphLayerUriCandidates(
              contextGraphId,
              MemoryLayer.WorkingMemory,
              opts.agentAddress,
              opts.kaNumber,
              opts.subGraphName,
            ),
            graphPrefixes: [],
          };
        }
        return {
          graphs: [contextGraphAssertionUri(
            contextGraphId,
            opts.agentAddress,
            opts.assertionName,
            opts.subGraphName,
          )],
          graphPrefixes: [],
        };
      }
      // PR #1107 review (🟡): span the primary address AND every
      // same-identity alias so a node default agent's legacy peerId-keyed
      // drafts and rc.17+ wallet-keyed drafts are both visible from one
      // unscoped WM read. New full EVM-address writes use the lowercase core
      // identity, while the caller's original casing is retained as a legacy
      // read prefix for graphs written before canonicalization.
      const graphPrefixes: string[] = [];
      const seen = new Set<string>();
      for (const address of [opts.agentAddress, ...(opts.agentAddressAliases ?? [])]) {
        if (!address) continue;
        // Working memory lives in TWO graph families, and an unscoped read has
        // to span both:
        //
        //   1. the uniform per-KA layout `…/_working_memory/{addr}/{number}`,
        //   2. the name-keyed layout `…/assertion/{addr}/{name}`.
        //
        // (2) is not dead legacy. `DKGPublisher.wmGraphUri` falls back to
        // `contextGraphAssertionUri` whenever `resolveKaGraphIdentity` returns
        // null, so drafts still land there today — and this view's OWN
        // by-name branch above reads exactly that shape via
        // `contextGraphAssertionUri`. Scanning only (1) here made the
        // prefix-scan branch strictly narrower than the by-name branch of the
        // same view: `get` by assertion name found a draft that an unscoped
        // working-memory query could not. Both families are keyed by the
        // SAME address, so spanning them widens coverage without ever
        // crossing an agent boundary.
        for (const candidate of [
          ...contextGraphLayerPrefixCandidates(
            contextGraphId,
            MemoryLayer.WorkingMemory,
            address,
            opts.subGraphName,
          ),
          ...contextGraphAssertionPrefixCandidates(
            contextGraphId,
            address,
            opts.subGraphName,
          ),
        ]) {
          if (seen.has(candidate)) continue;
          seen.add(candidate);
          graphPrefixes.push(candidate);
        }
      }
      return {
        graphs: [],
        // Combine main's same-identity alias span (#1107 review 🟡) with
        // #1132's sub-graph scoping (#184/#675): one prefix per alias address,
        // each carrying the optional sub-graph suffix.
        graphPrefixes,
      };
    }
    case 'shared-working-memory':
      // Uniform layout: SWM is per-KA `…/_shared_memory/{addr}/{number}` (the prefix);
      // the bare bucket is kept as a read-both fallback (empty in the pure per-KA flow).
      return {
        graphs: [contextGraphSharedMemoryUri(contextGraphId, opts?.subGraphName)],
        graphPrefixes: [`did:dkg:context-graph:${contextGraphId}${sg}/_shared_memory/`],
      };
    case 'verifiable-memory': {
      // `minTrust` is a verifiable-memory concept. The earlier iterations ran the
      // numeric/enum validation at the top of `resolveViewGraphs`,
      // but that meant a caller who passes a generic options object
      // (e.g. `{ agentAddress, minTrust }`) across views would get
      // a 400 on `working-memory`/`shared-working-memory` too,
      // where the option is documented as ignored. Keep the
      // validation here so only verifiable-memory consumers see it.
      assertValidViewMinTrust(opts?.minTrust);

      if (opts?.verifiedGraph) {
        return {
          graphs: [contextGraphVerifiableMemoryUri(contextGraphId, opts.verifiedGraph, opts.subGraphName)],
          graphPrefixes: [],
        };
      }
      // RC11 / PR-A (Codex review fix on #671, comment 3302058969):
      // re-include the root content graph
      // `did:dkg:context-graph:{id}` alongside the `_verifiable_memory/*`
      // post-`verify` named graphs.
      //
      // The PR2 first cut dropped the root from VM to plug the
      // "tentative VM" leak (failed publishes used to leave triples in
      // the root graph and surfaced via `view: 'verifiable-memory'`).
      // That leak is now fixed at the publisher: the root-graph
      // `store.insert(normalizedQuads)` was moved INSIDE the
      // chain-success branch of `DKGPublisher.publish` (see
      // `packages/publisher/src/dkg-publisher.ts` "RC11 / PR2: write
      // the published public quads into the root data graph ONLY after
      // the chain has confirmed"), so a failed on-chain publish writes
      // nothing to the root graph. The three intentional-local
      // branches (`no on-chain CG id`, `chain not V10-ready`,
      // `private data — no ACKs collectable`) write through
      // `finalizeIntentionalLocalPublish` — these are deliberate
      // local-only publishes, not failed chain publishes, and were
      // already part of VM pre-PR2.
      //
      // Dropping the root graph here was a behavioural break for
      // existing callers (memory-search flows and the daemon's
      // `/api/query?view=verifiable-memory` route after named VM publish):
      // a successful publish would
      // silently disappear from VM until a separate `verify()` wrote
      // into `_verifiable_memory/{vmId}`. Restoring the root graph keeps
      // confirmed publisher-side data immediately queryable via VM
      // while `_verifiable_memory/*` remains the source of truth for
      // cross-node consensus-verified data (still stamped with
      // `dkg:trustLevel` ConsensusVerified by
      // `DKGAgent.promoteToVerifiableMemory`).
      return {
        // Include the content ROOT graph: the bare CG data graph for an
        // unscoped read, or the sub-graph root `…/{cg}/{sub}` when scoped.
        // Codex #1132 review: the publisher's intentional-local / pre-verify
        // sub-graph publishes land in `…/{cg}/{sub}` (not `…/_verifiable_memory/*`),
        // so a sub-graph VM read previously returned `[]` and missed confirmed
        // data — mirror the root-CG branch and include the sub-graph root.
        graphs: [opts?.subGraphName
          ? contextGraphSubGraphUri(contextGraphId, opts.subGraphName)
          : `did:dkg:context-graph:${contextGraphId}`],
        graphPrefixes: [`did:dkg:context-graph:${contextGraphId}${sg}/_verifiable_memory/`],
      };
    }
  }
}

