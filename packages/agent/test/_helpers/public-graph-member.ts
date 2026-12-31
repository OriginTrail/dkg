// SPDX-License-Identifier: Apache-2.0

/**
 * The calls a member of a public Context Graph registered on chain makes
 * through the daemon's routes, and what a node then shows of the graph: for the
 * end-to-end suites that run real agents with data directories (the daemon's mode).
 */
import { expect } from 'vitest';
import type { DKGAgent } from '../../src/index.js';
import { pollUntil } from './real-chain-agent.js';

export interface Statement {
  readonly subject: string;
  readonly predicate: string;
  readonly object: string;
}

/**
 * `POST /api/context-graph/subscribe`: the chain admits the subscription, the
 * node subscribes, and the catch-up job obtains the graph's definition with the
 * chain proof. Resolves with how the definition came: from a peer (`fetched`),
 * from the chain (`chain-attested`), or before this call (`already-confirmed`).
 */
export async function subscribeToPublicGraph(member: DKGAgent, contextGraphId: string, onChainId: string): Promise<string> {
  const admission = await pollUntil(
    () => member.resolveContextGraphSubscriptionBootstrapAuthority(contextGraphId, {
      callerAgentAddress: member.getDefaultAgentAddress()!.toLowerCase(),
      allowSubscriptionFallback: false,
    }),
    (decision) => decision.outcome === 'allowed',
    60_000,
    1_000,
  );
  expect(admission).toMatchObject({ outcome: 'allowed', source: 'registered-chain', reason: 'chain-public' });
  expect(admission.onChainId?.toString(10)).toBe(onChainId);
  member.subscribeToContextGraph(contextGraphId, { syncMode: 'always-on', onChainId });
  await member.reconcileRfc64CatalogResponsibilityV1(contextGraphId);
  const definition = await pollUntil(
    () => member.bootstrapRfc64CatalogContextGraphMetadataFromPeersV1(contextGraphId, undefined, { contextGraphId, onChainId })
      .catch((error: unknown) => `failed: ${error instanceof Error ? error.message : String(error)}`),
    (outcome) => ['fetched', 'chain-attested', 'already-confirmed'].includes(outcome),
    60_000,
    1_000,
  );
  expect(['fetched', 'chain-attested', 'already-confirmed'], 'how the member obtained the definition').toContain(definition);
  expect(await member.contextGraphExists(contextGraphId), 'the member knows the graph').toBe(true);
  return definition;
}

/** `POST /api/knowledge-assets` (create and write), then `swm/share`. */
export async function writeAndShare(
  author: DKGAgent,
  contextGraphId: string,
  name: string,
  statements: readonly Statement[],
  subGraphName?: string,
) {
  const scope = subGraphName === undefined ? {} : { subGraphName };
  await author.assertion.create(contextGraphId, name, scope);
  await author.assertion.write(contextGraphId, name, statements.map((statement) => ({ ...statement })), scope);
  const shared = await author.assertion.promote(contextGraphId, name, scope);
  expect(shared.sealed, `"${name}" was sealed and shared`).toBe(true);
  expect(shared.promotedCount).toBeGreaterThan(0);
  return shared;
}

/**
 * The share is in the reader's own shared memory, with exactly these values.
 * What a write returns is counted on the writing node and says nothing about
 * other nodes, so a suite asks the node that should have received it.
 */
export async function expectSharedAt(
  reader: DKGAgent,
  who: string,
  contextGraphId: string,
  { subject, predicate, object }: Statement,
  subGraphName?: string,
): Promise<void> {
  await expect.poll(async () => {
    const result = await reader.query(`SELECT ?value WHERE { <${subject}> <${predicate}> ?value }`, {
      contextGraphId,
      view: 'shared-working-memory',
      ...(subGraphName === undefined ? {} : { subGraphName }),
    });
    return result.bindings.map((row) => String(row['value']));
  }, { timeout: 90_000, interval: 500, message: `${subject} in the shared memory of ${who}` }).toEqual([object]);
}
