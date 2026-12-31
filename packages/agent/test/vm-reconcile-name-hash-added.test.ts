/**
 * A subscribe that knows the graph's on-chain id stores the row without the
 * name hash. The scan of the chain adds it a few seconds later, while the first
 * pass over the graph runs. The hash is that of the name the pass works under,
 * so the pass goes on. The binding registry and the rows are the agent's own.
 */
import { describe, expect, it } from 'vitest';
import { ethers } from 'ethers';
import { ContextGraphBindingState } from '../src/context-graph-binding-state.js';
import { continueContextGraphSubscriptionLine } from '../src/context-graph-subscription-policy.js';
import type { ContextGraphSub } from '../src/dkg-agent-types.js';
import { vmReconcileSubscriptionTargetHolds } from '../src/internal/vm-reconcile-held-target.js';

const GRAPH = 'joined-graph';
const OF_ITS_NAME = ethers.keccak256(ethers.toUtf8Bytes(GRAPH));

function holdsAfter(started: Partial<ContextGraphSub>, stored: Partial<ContextGraphSub>): boolean {
  const row: ContextGraphSub = { subscribed: true, synced: false, syncMode: 'always-on', onChainId: '3', ...started };
  const bindings = new ContextGraphBindingState();
  const target = { ...bindings.currentBindingFor(GRAPH, row)!, bindingGeneration: bindings.capture(GRAPH), sub: row };
  const next = { ...row, ...stored };
  continueContextGraphSubscriptionLine(row, next);
  return vmReconcileSubscriptionTargetHolds(bindings, GRAPH, next, target);
}

describe('a pass over a graph whose row had no name hash yet', () => {
  it('goes on when the hash of the graph\'s name is added, also with the name and confirmed metadata', () => {
    expect(holdsAfter({}, { onChainHash: OF_ITS_NAME })).toBe(true);
    expect(holdsAfter({}, { onChainHash: OF_ITS_NAME, name: 'Joined graph', metaSynced: true })).toBe(true);
  });

  it('ends when another hash is added, or something else changes with it', () => {
    expect(holdsAfter({}, { onChainHash: `0x${'cd'.repeat(32)}` })).toBe(false);
    expect(holdsAfter({}, { onChainHash: OF_ITS_NAME, onChainId: '4' })).toBe(false);
    expect(holdsAfter({}, { onChainHash: OF_ITS_NAME, subscribed: false })).toBe(false);
  });

  it('ends when a hash the row had is taken away', () => {
    expect(holdsAfter({ onChainHash: OF_ITS_NAME }, { onChainHash: undefined })).toBe(false);
  });
});
