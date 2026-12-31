// SPDX-License-Identifier: Apache-2.0
import {
  contextGraphAssertionUri, contextGraphVerifiableMemoryUri, sharedViewGraphSelection,
  contextGraphLayerUriCandidates, contextGraphLayerPrefixCandidates, contextGraphAssertionPrefixCandidates,
  MemoryLayer, REMOVED_VIEWS, type GetView, type TrustLevel,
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
  /** Prefixes whose members must have exactly one trailing path segment. */
  oneSegmentPrefixes: string[];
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
            oneSegmentPrefixes: [],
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
          oneSegmentPrefixes: [],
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
        oneSegmentPrefixes: [],
      };
    }
    case 'shared-working-memory': {
      return sharedViewGraphSelection(view, contextGraphId, [opts?.subGraphName]);
    }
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
          oneSegmentPrefixes: [],
        };
      }
      return sharedViewGraphSelection(view, contextGraphId, [opts?.subGraphName]);
    }
  }
}
