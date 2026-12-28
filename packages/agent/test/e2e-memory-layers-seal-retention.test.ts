import { describe, it, expect, vi } from 'vitest';
import { SEAL_CAPABILITY_GAP_CODE } from '../src/dkg-agent-publish.js';
import {
  contextGraphMetaUri,
  contextGraphAssertionUri,
  ASSERTION_SEAL_PREDICATES,
  createOperationContext,
} from '@origintrail-official/dkg-core';
import { DKGAgent, createAgent, CG_ID, ENTITY_BASE, registerGraph, writeDraft } from './_helpers/memory-layers.js';

describe('rootless graph-scoped KA lifecycle', () => {
  async function sealExists(agent: DKGAgent, cg: string, name: string): Promise<boolean> {
    const subj = contextGraphAssertionUri(cg, agent.defaultAgentAddress ?? agent.peerId, name);
    const metaGraph = contextGraphMetaUri(cg);
    for (const pred of Object.values(ASSERTION_SEAL_PREDICATES)) {
      const r = await agent.store.query(`ASK { GRAPH <${metaGraph}> { <${subj}> <${pred}> ?o } }`);
      if (r.type === 'boolean' && r.value) return true;
    }
    return false;
  }

  it('a rejected subset re-share preserves the prior seal and complete-share marker', async () => {
    const agent = await createAgent('Round9SubsetBot');
    await registerGraph(agent, 'Round9 Subset E2E');
    const name = 'r9-subset';
    const A = `${ENTITY_BASE}:a`, B = `${ENTITY_BASE}:b`;

    await writeDraft(agent, name, [
      { subject: A, predicate: 'http://schema.org/name', object: '"A"' },
      { subject: B, predicate: 'http://schema.org/name', object: '"B"' },
    ]);
    const full = await agent.assertion.promote(CG_ID, name);
    expect(full.sealed).toBe(true);
    expect(await sealExists(agent, CG_ID, name)).toBe(true);

    // A create retry plus a subset request is read-only and cannot clear the seal.
    await agent.assertion.create(CG_ID, name);
    await expect(
      agent.assertion.promote(CG_ID, name, { entities: [A] }),
    ).rejects.toMatchObject({ code: 'KA_ATOMIC_SHARE_REQUIRED' });
    expect(await sealExists(agent, CG_ID, name)).toBe(true);
    expect(
      await agent.publisher.hasSwmShareComplete(
        CG_ID,
        name,
        agent.defaultAgentAddress ?? agent.peerId,
      ),
    ).toBe(true);
  }, 40_000);

  it('a rejected skipSeal re-share preserves the prior sealed exact graph', async () => {
    const agent = await createAgent('Round9SkipSealBot');
    await registerGraph(agent, 'Round9 SkipSeal E2E');
    const name = 'r9-skipseal';
    const A = `${ENTITY_BASE}:a`, B = `${ENTITY_BASE}:b`;

    await writeDraft(agent, name, [
      { subject: A, predicate: 'http://schema.org/name', object: '"A"' },
      { subject: B, predicate: 'http://schema.org/name', object: '"B"' },
    ]);
    await agent.assertion.promote(CG_ID, name);
    expect(await sealExists(agent, CG_ID, name)).toBe(true);

    // Retry the removed unsealed share path without mutating the sealed graph.
    await agent.assertion.create(CG_ID, name);
    await expect(
      agent.assertion.promote(CG_ID, name, { skipSeal: true }),
    ).rejects.toMatchObject({ code: 'UNSEALED_SHARE_BLOCKED' });
    expect(await sealExists(agent, CG_ID, name)).toBe(true);
    const recovered = await agent.assertion.pullFrom(CG_ID, name, 'swm', { onConflict: 'replace' });
    expect(recovered.seeded).toBe(2);
    expect((await agent.assertion.query(CG_ID, name)).map((quad) => quad.object).sort()).toEqual(['"A"', '"B"']);
  }, 40_000);

  // A confirmed publish clears the marker; a later legacy SWM-finalize request
  // is read-only and cannot strand the surviving seal.
  it('confirmed publish clears the marker; legacy SWM finalize rejects without stranding the seal', async () => {
    const agent = await createAgent('Round9PostPublishBot');
    await registerGraph(agent, 'Round9 PostPublish E2E');
    const name = 'r9-postpub';
    const A = `${ENTITY_BASE}:a`;

    await writeDraft(agent, name, [{ subject: A, predicate: 'http://schema.org/name', object: '"A"' }]);
    await agent.assertion.promote(CG_ID, name);
    expect(await agent.publisher.hasSwmShareComplete(CG_ID, name, agent.defaultAgentAddress ?? agent.peerId)).toBe(true);

    const pub = await agent.publishFromFinalizedAssertion(CG_ID, name);
    expect(pub.status).toBe('confirmed');
    // step 3: the confirmed publish consumed the SWM share → marker cleared.
    expect(await agent.publisher.hasSwmShareComplete(CG_ID, name, agent.defaultAgentAddress ?? agent.peerId)).toBe(false);

    // The deprecated write bridge must reject before touching the published seal.
    const sealBefore = await sealExists(agent, CG_ID, name);
    let thrown: any;
    try { await agent.assertion.finalize(CG_ID, name, { layer: 'swm' }); } catch (e) { thrown = e; }
    expect(thrown).toBeTruthy();
    expect(thrown.code).toBe('LEGACY_KA_READ_ONLY');
    expect(await sealExists(agent, CG_ID, name)).toBe(sealBefore); // seal not stranded
  }, 40_000);

  // Even inconsistent legacy metadata (empty SWM with a surviving marker) is
  // never repaired through a write-side root migration; the seal stays intact.
  it('legacy SWM finalize on empty SWM rejects read-only without stranding the seal', async () => {
    const agent = await createAgent('Round9NoStrandBot');
    await registerGraph(agent, 'Round9 NoStrand E2E');
    const name = 'r9-nostrand';
    const A = `${ENTITY_BASE}:a`;

    await writeDraft(agent, name, [{ subject: A, predicate: 'http://schema.org/name', object: '"A"' }]);
    await agent.assertion.promote(CG_ID, name); // full share: seal + marker + SWM content
    expect(await sealExists(agent, CG_ID, name)).toBe(true);

    // Simulate an empty SWM while the marker survives: drain the SWM roots directly
    // (without clearing the marker), mimicking a consumed/missing SWM slice.
    await agent.publisher.clearPublishedSwmRoots(CG_ID, [A], undefined, createOperationContext('publishFromSWM'));

    // Rejection happens before source inspection or mutation.
    let thrown: any;
    try { await agent.assertion.finalize(CG_ID, name, { layer: 'swm' }); } catch (e) { thrown = e; }
    expect(thrown).toBeTruthy();
    expect(thrown.code).toBe('LEGACY_KA_READ_ONLY');
    expect(await sealExists(agent, CG_ID, name)).toBe(true); // NOT stranded (step 4)
  }, 40_000);

  // C (review): a DEFAULT full share whose internal seal FAILS with a residual
  // capability gap (NOT skipSeal, NOT stale/corrupt) must fail CLOSED:
  // UNSEALED_SHARE_BLOCKED is thrown BEFORE assertionPromote, so WM is preserved
  // (non-empty, not promoted) and SWM gains no new promotion.
  it('a full share whose seal fails (capability gap) fails closed with UNSEALED_SHARE_BLOCKED, preserving WM', async () => {
    const agent = await createAgent('UnsealedBlockedBot');
    await registerGraph(agent, 'Unsealed Blocked E2E');

    const name = 'capability-gap';
    await writeDraft(agent, name, [
      { subject: `${ENTITY_BASE}:cg`, predicate: 'http://schema.org/name', object: '"Capability Gap"' },
    ]);

    // Inject a CAPABILITY-GAP finalize failure (round 11: tagged with the stable
    // SEAL_CAPABILITY_GAP_CODE, exactly as assertionFinalize tags a no-signing-key /
    // non-V10-adapter / KA-number gap). promote() classifies it as recoverable and
    // wraps it as UNSEALED_SHARE_BLOCKED, failing BEFORE promoting.
    const spy = vi
      .spyOn(agent, 'assertionFinalize')
      .mockRejectedValue(Object.assign(
        new Error('assertionFinalize: custodial agent 0x.. has no private key on file'),
        { code: SEAL_CAPABILITY_GAP_CODE },
      ));
    try {
      let thrown: any;
      try {
        await agent.assertion.promote(CG_ID, name); // DEFAULT full share — seals by default.
      } catch (e) {
        thrown = e;
      }
      expect(thrown).toBeTruthy();
      expect(thrown.code).toBe('UNSEALED_SHARE_BLOCKED');
      expect(typeof thrown.recovery).toBe('string');
    } finally {
      spy.mockRestore();
    }

    // WM draft is PRESERVED (not emptied by a doomed promote).
    const wmAfter = await agent.assertion.query(CG_ID, name);
    expect(wmAfter.length).toBeGreaterThan(0);

    // SWM gained NO new promotion — the entity never reached shared memory.
    const swmAfter = await agent.query(
      `SELECT ?name WHERE { <${ENTITY_BASE}:cg> <http://schema.org/name> ?name }`,
      { contextGraphId: CG_ID, graphSuffix: '_shared_memory' },
    );
    expect(swmAfter.bindings.length).toBe(0);
  }, 30_000);

  // round 11 (reviewer 🟡 #2): a VALIDATION/integrity finalize error (NOT a
  // capability gap) must PROPAGATE with its ORIGINAL code — NOT be re-wrapped as
  // UNSEALED_SHARE_BLOCKED (whose recovery hint says "skipSeal:true", which would
  // push the invalid content into SWM). And it must NOT be promoted.
  it('round 11: a VALIDATION finalize error propagates (original error, NOT UNSEALED_SHARE_BLOCKED, NOT promoted)', async () => {
    const agent = await createAgent('ValidationNotUnsealedBot');
    await registerGraph(agent, 'Validation E2E');

    const name = 'validation-err';
    await writeDraft(agent, name, [
      { subject: `${ENTITY_BASE}:val`, predicate: 'http://schema.org/name', object: '"Valid"' },
    ]);

    // A validation error has NO SEAL_CAPABILITY_GAP code and does NOT match the
    // capability message regex — promote() must rethrow it untouched.
    const spy = vi
      .spyOn(agent, 'assertionFinalize')
      .mockRejectedValue(Object.assign(
        new Error('Cannot finalize assertion <...>: it has no quads. Write at least one quad before finalizing.'),
        { code: 'SOME_VALIDATION_CODE' },
      ));
    try {
      let thrown: any;
      try {
        await agent.assertion.promote(CG_ID, name);
      } catch (e) {
        thrown = e;
      }
      expect(thrown).toBeTruthy();
      // The ORIGINAL error surfaces — not the UNSEALED_SHARE_BLOCKED wrapper.
      expect(thrown.code).toBe('SOME_VALIDATION_CODE');
      expect(thrown.code).not.toBe('UNSEALED_SHARE_BLOCKED');
      expect(String(thrown.message)).toMatch(/it has no quads/);
    } finally {
      spy.mockRestore();
    }

    // WM preserved; nothing promoted to SWM.
    expect((await agent.assertion.query(CG_ID, name)).length).toBeGreaterThan(0);
    const swmAfter = await agent.query(
      `SELECT ?name WHERE { <${ENTITY_BASE}:val> <http://schema.org/name> ?name }`,
      { contextGraphId: CG_ID, graphSuffix: '_shared_memory' },
    );
    expect(swmAfter.bindings.length).toBe(0);
  }, 30_000);

  // A failed atomic promote must leave both the new WM draft and the last exact
  // SWM recovery version intact. This is the rootless replacement for the old
  // selective/non-sealing lifecycle test: partial shares no longer exist.
  it('a failed atomic promote preserves the draft and the prior exact SWM recovery version', async () => {
    const agent = await createAgent('TxnSealClearFailBot');
    await registerGraph(agent, 'Txn Seal Clear Fail E2E');

    const name = 'txn-fail';
    const A = `${ENTITY_BASE}:a`, B = `${ENTITY_BASE}:b`;
    await writeDraft(agent, name, [
      { subject: A, predicate: 'http://schema.org/name', object: '"A"' },
      { subject: B, predicate: 'http://schema.org/name', object: '"B"' },
    ]);
    // FULL share → seal present.
    await agent.assertion.promote(CG_ID, name);
    expect(await sealExists(agent, CG_ID, name)).toBe(true);

    // Enter the sanctioned edit loop. pullFrom archives the exact SWM seal,
    // clears the active seal, and re-opens a verified WM draft.
    const reopened = await agent.assertion.pullFrom(CG_ID, name, 'swm', { onConflict: 'replace' });
    expect(reopened.seeded).toBe(2);
    await agent.assertion.write(CG_ID, name, [
      { subject: A, predicate: 'http://schema.org/name', object: '"A2"' },
      { subject: B, predicate: 'http://schema.org/name', object: '"B2"' },
    ]);
    const spy = vi
      .spyOn(agent.publisher, 'assertionPromote')
      .mockRejectedValue(new Error('simulated promote failure (curator unconfirmed)'));
    try {
      await expect(agent.assertion.promote(CG_ID, name)).rejects.toThrow(/simulated promote failure/);
    } finally {
      spy.mockRestore();
    }

    // The failed commit leaves WM untouched. Recovery can still select the
    // archived exact seal and restore the prior two-triple SWM version.
    expect(await agent.assertion.query(CG_ID, name)).toHaveLength(4);
    const recovered = await agent.assertion.pullFrom(CG_ID, name, 'swm', { onConflict: 'replace' });
    expect(recovered.seeded).toBe(2);
    expect((await agent.assertion.query(CG_ID, name)).map((quad) => quad.object).sort())
      .toEqual(['"A"', '"B"']);
  }, 30_000);

  it('a selective share is rejected before commit and cannot clear the prior seal', async () => {
    const agent = await createAgent('TxnSealClearOkBot');
    await registerGraph(agent, 'Txn Seal Clear Ok E2E');

    const name = 'txn-ok';
    const A = `${ENTITY_BASE}:a`, B = `${ENTITY_BASE}:b`;
    await writeDraft(agent, name, [
      { subject: A, predicate: 'http://schema.org/name', object: '"A"' },
      { subject: B, predicate: 'http://schema.org/name', object: '"B"' },
    ]);
    await agent.assertion.promote(CG_ID, name);
    expect(await sealExists(agent, CG_ID, name)).toBe(true);

    // A create retry plus a selective request is rejected before commit.
    await agent.assertion.create(CG_ID, name);
    await expect(
      agent.assertion.promote(CG_ID, name, { entities: [A] }),
    ).rejects.toMatchObject({ code: 'KA_ATOMIC_SHARE_REQUIRED' });
    expect(await sealExists(agent, CG_ID, name)).toBe(true);
  }, 30_000);
});
