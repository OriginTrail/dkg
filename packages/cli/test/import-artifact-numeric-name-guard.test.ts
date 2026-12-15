// SPDX-License-Identifier: Apache-2.0
/**
 * The import-artifact read routes drop their owner guard only for a public +
 * open context graph. A local graph named "42", private and registered as
 * slot 7, keeps the guard even while public slot 42's policies are cached: the
 * agent's policy read answers for slot 7, never for the slot of that number.
 */
import { describe, expect, it } from 'vitest';
import { DKGAgent } from '@origintrail-official/dkg-agent';
import { isPublicOpenContextGraph } from '../src/daemon/routes/shared-assertion-helpers.js';

/** The agent's policy read on a host whose caches hold slot 42 (public, open) and slot 7 (private, curated). */
function agentWith(rows: Record<string, { onChainId?: string }>, options: { localGraph?: boolean } = {}) {
  const now = Date.now();
  const host = {
    onChainAccessPolicyCache: new Map([['42', 0], ['7', 1]]),
    onChainPublishPolicyCache: new Map([['42', 1], ['7', 0]]),
    onChainPublishPolicyCacheUpdatedAt: new Map([['42', now], ['7', now]]),
    localContextGraphProvenance: { hasLocalCreate: () => false },
    subscribedContextGraphs: new Map(Object.entries(rows)),
    resolveContextGraphNameHashBindingTarget: () => null,
    isLocalFirstUnregisteredContextGraph: async () => false,
    isContextGraphRegistered: async () => false,
    readLocalAccessPolicyEnum: async () => undefined,
    contextGraphExists: async () => options.localGraph ?? false,
    getContextGraphOnChainId: async () => null,
    chain: {},
    log: { warn: () => undefined },
  };
  return {
    getContextGraphOnChainPolicy: (id: string) =>
      (DKGAgent.prototype as any).getContextGraphOnChainPolicy.call(host, id),
  };
}

describe('the import-artifact owner guard for a context graph whose id is a number', () => {
  it('stays on for a private local graph named 42 registered as slot 7', async () => {
    expect(await isPublicOpenContextGraph(agentWith({ '42': { onChainId: '7' } }), '42')).toBe(false);
  });

  it('stays on for a local graph named 42 whose slot is not known', async () => {
    expect(await isPublicOpenContextGraph(agentWith({}, { localGraph: true }), '42')).toBe(false);
  });

  it('is dropped for public, open slot 42 named by its own id', async () => {
    expect(await isPublicOpenContextGraph(agentWith({}), '42')).toBe(true);
  });
});
