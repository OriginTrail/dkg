// SPDX-License-Identifier: Apache-2.0
/**
 * The owner of a public graph shares, registers the graph on chain, and shares
 * again. Its node makes one signed list before the registration and another one
 * after it. A node that has both, and the shares through them alone, ends all of
 * them when their time is over.
 *
 * Real: both nodes, their connection, the registration on an in-memory chain,
 * the lists that the owner's node makes, and what each node accepts as the
 * graph's policy. The lists are handed over in the process.
 */
import {
  assertSignedAuthorCatalogHeadEnvelopeV1, deriveAuthorCatalogScopeFromHeadV1, type CatalogSealDeploymentProfileV1, type ContextGraphIdV1, type NetworkIdV1,
} from '@origintrail-official/dkg-core';
import { verifyControlEnvelopeIssuerSignatureV1 } from '@origintrail-official/dkg-chain';
import { afterEach, expect, it, vi } from 'vitest';

import type { DKGAgent } from '../src/index.js';
import type { Rfc64PublicCatalogServiceV1 } from '../src/rfc64/public-catalog-service-v1.js';
import { shareText, statement } from './_helpers/graph-rule-nodes.js';
import { connect, eventually, sharedChain, startNode, stopNodes } from './_helpers/listed-member-nodes.js';
import { DAY, persistenceOf, receiveList } from './support/listed-copy-nodes.js';

afterEach(stopNodes, 60_000);

const headsOf = (agent: DKGAgent) => persistenceOf(agent).inventory.listAppliedCatalogHeadsV1();
const policyOf = (agent: DKGAgent, networkId: NetworkIdV1, graph: string) =>
  (agent as unknown as { rfc64PublicCatalogServiceV1: Rfc64PublicCatalogServiceV1 }).rfc64PublicCatalogServiceV1.acceptedPolicySnapshot(networkId, graph as ContextGraphIdV1)?.policy;

it('ends the shares of the lists from before and after the registration of their graph on chain', async () => {
  const chain = sharedChain();
  const [owner, other] = [await startNode('owner', chain), await startNode('other', chain)];
  const id = `${owner.address.toLowerCase()}/handbook`;
  const delivered = vi.spyOn(owner.agent, 'deliverRfc64CatalogHeadV1');
  /** The other node applies the owner's newest list, once it has `rows` rows. */
  const passOn = async (rows: number) => {
    const { announcement, deployment } = await eventually(async () => {
      const call = delivered.mock.calls.at(-1)?.[0];
      return call && { announcement: call.announcement, deployment: (call as unknown as { deployment?: CatalogSealDeploymentProfileV1 }).deployment };
    }, call => Boolean(call) && headsOf(owner.agent).some(head => head.currentCatalogHeadDigest === call!.announcement.catalogHeadObjectDigest && Number(head.inventoryRowCount) === rows)) as {
      announcement: Parameters<typeof receiveList>[2]; deployment?: CatalogSealDeploymentProfileV1 };
    const head = await persistenceOf(owner.agent).controlObjects.getVerifiedObjectByDigest({
      objectDigest: announcement.catalogHeadObjectDigest, verifyIssuerSignature: verifyControlEnvelopeIssuerSignatureV1 });
    assertSignedAuthorCatalogHeadEnvelopeV1(head!.envelope);
    const scope = deriveAuthorCatalogScopeFromHeadV1(head!.envelope.payload);
    const profile = deployment ?? await (owner.agent as unknown as { resolveRfc64AutoPublishDeploymentProfileV1(network: string): Promise<CatalogSealDeploymentProfileV1> })
      .resolveRfc64AutoPublishDeploymentProfileV1(scope.networkId);
    await expect(receiveList(owner.agent, other.agent, announcement, scope, profile)).resolves.toMatchObject({ appliedHeadStatus: 'applied', inventoryRowCount: rows });
    return scope;
  };
  const held = async () => {
    const found: string[] = [];
    for (const text of ['one', 'two']) {
      const result = await other.agent.store.query(`ASK { GRAPH ?g { <${statement(text).subject}> ?p ?o } }`);
      if (result.type === 'boolean' && result.value) found.push(text);
    }
    return found;
  };
  const cleanUp = async (limitMs: number) => {
    await new Promise(resolve => setTimeout(resolve, 5));
    (other.agent as unknown as { config: { sharedMemoryTtlMs: number } }).config.sharedMemoryTtlMs = limitMs;
    await other.agent.cleanupExpiredSharedMemory();
  };

  await owner.agent.createContextGraph({ id, name: id, accessPolicy: 0, callerAgentAddress: owner.address });
  await shareText(owner.agent, id, 'one', 'one');
  const before = await passOn(1);

  await connect(other.agent, owner.agent);
  const { onChainId } = await owner.agent.registerContextGraph(id, { callerAgentAddress: owner.address });
  other.agent.subscribeToContextGraph(id, { syncMode: 'always-on', onChainId: String(onChainId) });
  await other.agent.reconcileRfc64CatalogResponsibilityV1(id);
  for (const { agent } of [owner, other]) {
    expect(await eventually(() => policyOf(agent, before.networkId, id)?.source.kind, kind => kind === 'finalized-chain')).toBe('finalized-chain');
  }
  await shareText(owner.agent, id, 'two', 'two');
  const after = await passOn(2);
  expect([before.governanceChainId, after.governanceChainId]).toEqual([null, '31337']);
  expect(headsOf(other.agent)).toHaveLength(2);

  await cleanUp(DAY);
  expect(await held()).toEqual(['one', 'two']);
  await cleanUp(1);
  expect(await held()).toEqual([]);
}, 120_000);
