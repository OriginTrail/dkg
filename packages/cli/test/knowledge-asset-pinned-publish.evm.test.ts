// SPDX-License-Identifier: Apache-2.0
import { ethers } from 'ethers';
import { describe, expect, it, vi } from 'vitest';
import { buildAuthorAttestationTypedData } from '@origintrail-official/dkg-core';
import { computeFlatKCRootV10 } from '@origintrail-official/dkg-publisher';
import { createAgent } from '../../agent/test/_helpers/memory-layers.js';
import { createKnowledgeAssetRouteHarness, CG_ID, ASSERTION_NAME } from './_helpers/knowledge-asset-route.js';

// Use the same agent instance as the EVM fixture for process-wide queue registration.
vi.mock('@origintrail-official/dkg-agent', async () => import('../../agent/src/index.js'));

describe('signed creation through pinned publication', () => {
  const { startWith, postRoot, post } = createKnowledgeAssetRouteHarness();
  it.each([true, false])('keeps a signed commitment and rejects same-slot substitutions (agent token %s)', async scoped => {
    const agent = await createAgent('PinnedAuthor', { rfc64CatalogActivation: { enabled: false } });
    await agent.createContextGraph({ id: CG_ID, name: CG_ID });
    await agent.registerContextGraph(CG_ID);
    const wallet = ethers.Wallet.createRandom();
    const reservedKaId = (BigInt(wallet.address) << 96n) | 7n;
    const quads = [{ subject: 'urn:test:pin', predicate: 'urn:label', object: '"signed"', graph: '' }];
    const typed = buildAuthorAttestationTypedData({
      chainId: await agent.chain.getEvmChainId!(), kav10Address: await agent.chain.getKnowledgeAssetsLifecycleAddress!(),
      authorAddress: wallet.address, reservedKaId, schemeVersion: 1, merkleRoot: computeFlatKCRootV10(quads, []),
    });
    const sig = ethers.Signature.from(await wallet.signTypedData(typed.domain, typed.types, typed.message));
    const preSignedAuthorAttestation = { address: wallet.address, reservedKaId: reservedKaId.toString(),
      signature: { r: sig.r, vs: sig.yParityAndS } };
    const submit = vi.spyOn(agent, 'publishFromSharedMemory');
    await startWith({ create: agent.assertion.create.bind(agent.assertion), history: agent.assertion.history.bind(agent.assertion),
      write: agent.assertion.write.bind(agent.assertion), finalize: agent.assertion.finalize.bind(agent.assertion) },
      { resolveAgentByToken: (token: string) => token === 'pinned' ? wallet.address : undefined,
        publishFromFinalizedAssertion: agent.publishFromFinalizedAssertion.bind(agent) },
      scoped ? { requestAgentAddress: wallet.address, requestToken: 'pinned' } : {});
    const previous = buildAuthorAttestationTypedData({
      chainId: await agent.chain.getEvmChainId!(), kav10Address: await agent.chain.getKnowledgeAssetsLifecycleAddress!(),
      authorAddress: wallet.address, reservedKaId, schemeVersion: 1,
      merkleRoot: computeFlatKCRootV10([{ ...quads[0], object: '"original"' }], []),
    });
    const original = ethers.Signature.from(await wallet.signTypedData(previous.domain, previous.types, previous.message));
    const prior = await postRoot({ contextGraphId: CG_ID, name: ASSERTION_NAME, quads: [{ ...quads[0], object: '"original"' }],
      preSignedAuthorAttestation: { ...preSignedAuthorAttestation, signature: { r: original.r, vs: original.yParityAndS } } });
    expect(prior.status, JSON.stringify(prior.body)).toBe(201);
    expect(prior.body.authorDigest).toBe(ethers.TypedDataEncoder.hash(previous.domain, previous.types, previous.message));
    await agent.assertion.discard(CG_ID, ASSERTION_NAME, { agentAddress: wallet.address });
    const signed = { contextGraphId: CG_ID, preSignedAuthorAttestation };
    const created = await postRoot({ ...signed, name: ASSERTION_NAME, quads });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const expectedAuthorDigest = created.body.authorDigest;
    expect(expectedAuthorDigest).toBe(ethers.TypedDataEncoder.hash(typed.domain, typed.types, typed.message));
    const conflict = await post('wm/finalize', { ...signed, preSignedAuthorAttestation: {
      ...preSignedAuthorAttestation, signature: { ...preSignedAuthorAttestation.signature, r: ethers.ZeroHash },
    } });
    expect(conflict, JSON.stringify(conflict.body)).toMatchObject({ status: 409, body: { code: 'AUTHOR_ATTESTATION_CONFLICT' } });
    const retry = await post('wm/finalize', signed);
    expect(retry, JSON.stringify(retry.body)).toMatchObject({ status: 200, body: { eip712Digest: expectedAuthorDigest } });
    await agent.assertion.promote(CG_ID, ASSERTION_NAME, { agentAddress: wallet.address });
    const publish = { contextGraphId: CG_ID, selectedAuthorAgentAddress: wallet.address, expectedAuthorDigest };
    const denied = await post('vm/publish-pinned', { ...publish, expectedAuthorDigest: prior.body.authorDigest });
    expect(denied, JSON.stringify(denied.body)).toMatchObject({ status: 409, body: { code: 'PUBLISH_INTENT_STALE' } });
    expect(submit).not.toHaveBeenCalled();
    const published = await post('vm/publish-pinned', publish);
    expect(published.status, JSON.stringify(published.body)).toBe(200);
    expect(submit).toHaveBeenCalledOnce();
  }, 90_000);
});
