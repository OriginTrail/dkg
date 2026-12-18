// SPDX-License-Identifier: Apache-2.0
import { expect, it, vi } from 'vitest';
import { NoChainAdapter } from '@origintrail-official/dkg-chain';
import { LOCAL_ID, NAME_HASH, selectedFixture } from './context-graph-registration-binding.fixture.js';
import type { DKGAgent } from '../src/dkg-agent.js';
import { caller, id, replica } from './context-graph-read.fixture.js';

it.each(['registered', 'rfc64', 'approved-private-replica', 'pending'])('withholds a legacy grant when the second metadata read activates %s', async kind => {
  const { api, check } = replica();
  api.resolveRfc64PrivateReadRosterV1.mockReturnValue(undefined);
  api.discovery.mockResolvedValue({ kind: 'unregistered', unregisteredEvidence: 'local-create' });
  let reads = 0;
  const transport = vi.fn();
  Object.assign(api, {
    isPrivateContextGraph: async () => true, getExplicitAccessPolicy: async () => 'private',
    resolveSwmTransportAuthority: transport,
    getCgMeta: async () => {
      if (++reads === 2) {
        if (kind === 'registered') api.discovery.mockResolvedValue({ kind: 'registered', provenance: 'numeric-id', onChainId: 9n });
        else if (kind === 'rfc64') api.resolveRfc64PrivateReadRosterV1.mockReturnValue([caller]);
        else if (kind === 'pending') api.subscribedContextGraphs.set(id, { pendingMeta: true });
        else api.discovery.mockResolvedValue({ kind: 'unregistered', approvedPrivateReplicaAuthority: { memberAddresses: [caller] } });
      }
      return { allowedAgents: [caller], participantAgents: [], revokedAgents: [] };
    },
  });
  expect(await check()).toMatchObject({ outcome: 'unavailable', reason: 'read-authority-changed' });
  expect(reads).toBe(2);
  expect(transport).not.toHaveBeenCalled();
});

it('never falls back to an unrelated live roster after a named snapshot fails', async () => {
  const { api, check, live, lookup } = replica();
  api.contextGraphNameCommitment = () => NAME_HASH;
  lookup.mockResolvedValue(22n);
  const named = vi.fn().mockRejectedValueOnce(new Error('different fork'))
    .mockResolvedValue({ active: true, accessPolicy: 1, participantAgents: [caller] });
  const roster = vi.fn().mockResolvedValue([caller]);
  Object.assign(api.chain, { getNamedContextGraphLiveAuthority: named, getContextGraphParticipantAgents: roster });
  expect(await check()).toMatchObject({ outcome: 'unavailable' });
  expect(named).toHaveBeenCalledWith(22n, NAME_HASH.toLowerCase(), expect.anything());
  named.mockResolvedValueOnce({ active: true, accessPolicy: 1 });
  expect(await check()).toMatchObject({ outcome: 'unavailable' });
  expect(roster).not.toHaveBeenCalled();
  named.mockResolvedValueOnce({ active: true, accessPolicy: 0, participantAgents: [] })
    .mockResolvedValueOnce({ active: true, accessPolicy: 0, participantAgents: [] });
  expect(await check()).toMatchObject({ outcome: 'ok', accessPolicy: 'public' });
  expect(await check()).toMatchObject({ outcome: 'ok', authority: 'registered-chain', onChainId: 22n });
  expect(live).not.toHaveBeenCalled();
});

it('does not reuse a cached absence and checks the subscription commitment on each observation', async () => {
  const { api, check, live } = replica();
  const commitment = '0x' + 'ab'.repeat(32);
  api.resolveContextGraphNameHashBindingTarget = vi.fn().mockReturnValue({
    localId: id, subscription: { onChainHash: commitment }, nameHash: commitment,
  });
  const current = api.chain.resolveContextGraphIdsByNameHashes;
  current.mockImplementation(async ([key]) => key === commitment ? new Map([[key, 22n]]) : new Map());
  live.mockResolvedValue({ active: true, accessPolicy: 1, participantAgents: [] });
  expect(await api.chain.resolveContextGraphIdByNameHash(commitment)).toBeNull();
  expect(await check('alias')).toEqual({ outcome: 'refused' });
  expect(api.chain.resolveContextGraphIdByNameHash).toHaveBeenCalledTimes(1);
  expect(current).toHaveBeenCalledWith([commitment], expect.objectContaining({ signal: expect.any(AbortSignal) }));
  expect(live).toHaveBeenCalledTimes(1);
  current.mockClear();
  const named = api.chain.getNamedContextGraphLiveAuthority.mockClear();
  live.mockResolvedValue({ active: true, accessPolicy: 1, participantAgents: [caller] });
  expect(await check('alias')).toMatchObject({ outcome: 'ok', authority: 'registered-chain' });
  expect(current.mock.calls.map(([hashes]) => hashes)).toEqual([[commitment], [commitment]]);
  expect(named.mock.calls.map(([slot, hash]) => [slot, hash])).toEqual([[22n, commitment], [22n, commitment]]);
});

it('uses a fresh registration even when finalized absence alone cannot authorize fallback', async () => {
  const { api, check, lookup } = replica();
  const { agent } = selectedFixture();
  agent.subscribedContextGraphs.clear();
  agent.wireIdToLocalCgId.clear();
  const miss = vi.fn(async () => null);
  Object.assign(agent.chain, {
    contextGraphAuthorityIndexRevisionReader: {
      resolveFinalizedContextGraphIdByNameHash: miss, whenIdle: async () => {},
    },
  });
  api.contextGraphNameCommitment = () => NAME_HASH;
  Object.assign(agent.chain, { resolveContextGraphIdsByNameHashes: api.chain.resolveContextGraphIdsByNameHashes });
  api.resolveContextGraphRegistrationBinding.mockImplementation(agent.resolveContextGraphRegistrationBinding.bind(agent));
  expect(await check(LOCAL_ID)).toMatchObject({ outcome: 'unavailable', reason: 'finalized-name-absence-unaccepted' });
  lookup.mockRejectedValueOnce(new Error('chain offline'));
  expect(await check(LOCAL_ID)).toMatchObject({ outcome: 'unavailable', reason: 'chain-name-binding-unavailable' });
  lookup.mockResolvedValue(37n);
  expect(await check(LOCAL_ID)).toMatchObject({ outcome: 'ok', authority: 'registered-chain', onChainId: 37n });
  expect(miss).toHaveBeenCalled();
});

it('confirms an inactive finalized name at its current slot before classifying liveness', async () => {
  const { api, check, lookup, live } = replica();
  const { agent } = selectedFixture();
  agent.subscribedContextGraphs.clear();
  agent.wireIdToLocalCgId.clear();
  api.contextGraphNameCommitment = () => NAME_HASH;
  const snapshot = { contextGraphId: '37', nameHash: NAME_HASH, active: false };
  Object.assign(agent.chain, {
    contextGraphAuthorityIndexRevisionReader: {
      resolveFinalizedContextGraphAuthoritySnapshotsByNameHashes: async () => new Map([[NAME_HASH, snapshot]]),
      whenIdle: async () => {},
    },
    resolveContextGraphIdsByNameHashes: api.chain.resolveContextGraphIdsByNameHashes,
  });
  api.resolveContextGraphRegistrationBinding.mockImplementation(agent.resolveContextGraphRegistrationBinding.bind(agent));
  expect(await agent.resolveContextGraphRegistrationBinding(LOCAL_ID)).toMatchObject({ kind: 'unavailable' });
  lookup.mockResolvedValue(37n);
  live.mockResolvedValueOnce({ active: false, accessPolicy: 1, participantAgents: [] });
  expect(await check(LOCAL_ID)).toEqual({ outcome: 'refused' });
  expect(api.chain.getNamedContextGraphLiveAuthority).toHaveBeenCalledWith(37n, NAME_HASH.toLowerCase(), expect.objectContaining({ signal: expect.any(AbortSignal) }));
  live.mockRejectedValueOnce(new Error('probe unanswered'));
  expect(await check(LOCAL_ID)).toMatchObject({ outcome: 'unavailable' });
  expect(live).toHaveBeenCalledTimes(2);
  snapshot.nameHash = '0x' + 'cd'.repeat(32);
  expect(await check(LOCAL_ID)).toMatchObject({ outcome: 'unavailable' });
  expect(live).toHaveBeenCalledTimes(2);
});

it.each(['authoritative', 'ontology'])('checks the actual live slot for a named %s binding', async provenance => {
  const { api, live, check, lookup } = replica();
  api.discovery.mockResolvedValue({ kind: 'registered', provenance, onChainId: 22n });
  const key = api.contextGraphNameCommitment(id);
  const other = '0x' + 'aa'.repeat(32);
  const names = new Map([[22n, other], [23n, key]]);
  const slot = vi.fn(async (slotId: bigint) => names.get(slotId));
  Object.assign(api.chain, { getContextGraphNameHash: slot });
  expect(await check()).toMatchObject({ outcome: 'unavailable' });
  expect(live).not.toHaveBeenCalled();
  names.set(22n, key);
  names.set(23n, other);
  expect(await check()).toMatchObject({ outcome: 'ok', onChainId: 22n });
  expect(slot).toHaveBeenCalledTimes(3);
  live.mockClear();
  slot.mockResolvedValueOnce(api.contextGraphNameCommitment(id)).mockResolvedValueOnce('0x' + 'ab'.repeat(32));
  expect(await check()).toMatchObject({ outcome: 'unavailable', reason: 'chain-name-binding-unavailable' });
  expect(live).toHaveBeenCalledOnce();
  expect(slot.mock.calls.map(([slotId]) => slotId)).toEqual([22n, 22n, 22n, 22n, 22n]);
  expect(lookup).not.toHaveBeenCalled();
});

it('never substitutes a same-name registration for a local draft', async () => {
  const { api, check, lookup, live } = replica();
  api.discovery.mockResolvedValue({ kind: 'unregistered', unregisteredEvidence: 'local-create' });
  Object.assign(api, { isPrivateContextGraph: async () => true, getExplicitAccessPolicy: async () => 'private' });
  api.resolveRfc64PrivateReadRosterV1.mockReturnValue(undefined);
  lookup.mockResolvedValue(22n);
  live.mockResolvedValue({ active: true, accessPolicy: 0, participantAgents: [] });
  expect(await check()).toMatchObject({ outcome: 'unavailable', reason: 'chain-name-binding-unavailable' });
  expect(live).not.toHaveBeenCalled();
  api.discovery.mockResolvedValue({ kind: 'registered', onChainId: 33n, provenance: 'authoritative' });
  Object.assign(api.chain, { getContextGraphNameHash: async () => NAME_HASH });
  api.contextGraphNameCommitment = () => NAME_HASH;
  live.mockResolvedValue({ active: true, accessPolicy: 1, participantAgents: [caller] });
  expect(await check()).toMatchObject({ outcome: 'ok', onChainId: 33n, accessPolicy: 'private' });
});

it('refuses to grant registered access from an older or competing second block', async () => {
  const { api, check } = replica();
  api.discovery.mockResolvedValue({ kind: 'registered', onChainId: 22n, provenance: 'numeric-id' });
  const live = vi.fn();
  Object.assign(api.chain, { getNumericContextGraphLiveAuthority: live });
  const at = (number: number, hash: string) => ({ active: true, accessPolicy: 1, participantAgents: [caller],
    authorityBlock: { number, hash } });
  for (const later of [at(5, 'older'), at(6, 'other')]) {
    live.mockResolvedValueOnce(at(6, 'current')).mockResolvedValueOnce(later);
    expect(await check()).toMatchObject({ outcome: 'unavailable' });
  }
  const bound = (storageBinding: string, isCurrent = () => true) => ({
    ...at(6, 'current'), authorityBlock: { ...at(6, 'current').authorityBlock, storageBinding, isCurrent },
  });
  live.mockResolvedValueOnce(bound('original')).mockResolvedValueOnce(bound('replacement'));
  expect(await check()).toMatchObject({ outcome: 'unavailable' });
  live.mockResolvedValueOnce(bound('original')).mockResolvedValueOnce(bound('original', () => false));
  expect(await check()).toMatchObject({ outcome: 'unavailable' });
  live.mockResolvedValueOnce(bound('original')).mockResolvedValueOnce(bound('original'));
  expect(await check()).toMatchObject({ outcome: 'ok' });
  live.mockResolvedValueOnce(at(6, 'current')).mockResolvedValueOnce({ ...at(7, 'next'), participantAgents: [] });
  expect(await check()).toMatchObject({ outcome: 'refused' });
});

it('refuses a revoked numeric caller even if the ordinary primary would grant', async () => {
  const { api, check, live } = replica();
  api.discovery.mockResolvedValue({ kind: 'registered', onChainId: 22n, provenance: 'numeric-id' });
  live.mockResolvedValue({ active: true, accessPolicy: 1, participantAgents: [caller] });
  const strict = vi.fn().mockResolvedValue({ active: true, accessPolicy: 1, participantAgents: [] });
  Object.assign(api.chain, { getNumericContextGraphLiveAuthority: strict });
  expect(await check()).toMatchObject({ outcome: 'refused' });
  expect(strict).toHaveBeenCalledWith(22n, expect.objectContaining({ signal: expect.any(AbortSignal) }));
  expect(live).not.toHaveBeenCalled();
});

it('uses the separate participant read for a numeric binding', async () => {
  const { api, check, live } = replica();
  api.discovery.mockResolvedValue({ kind: 'registered', onChainId: 22n, provenance: 'numeric-id' });
  live.mockResolvedValue({ active: true, accessPolicy: 1 });
  const roster = vi.fn().mockResolvedValue([caller]);
  Object.assign(api.chain, { getContextGraphParticipantAgents: roster });
  expect(await check()).toMatchObject({ outcome: 'ok', accessPolicy: 'private' });
  expect(roster).toHaveBeenCalledWith(22n, expect.anything());
});

it('admits an explicit local graph without a chain, but a configured chain must answer', async () => {
  const { api, check } = replica();
  api.resolveRfc64PrivateReadRosterV1.mockReturnValue(undefined);
  api.discovery.mockResolvedValue({ kind: 'unregistered', unregisteredEvidence: 'local-create' });
  Reflect.deleteProperty(api.chain, 'resolveContextGraphIdsByNameHashes');
  expect(await check()).toMatchObject({ outcome: 'unavailable' });
  Object.assign(api, { chain: new NoChainAdapter() });
  expect(await check()).toMatchObject({ outcome: 'ok', authority: 'legacy-local', accessPolicy: 'public' });
  api.keepsContextGraphLocally.mockReturnValue(false);
  expect(await check()).toEqual({ outcome: 'refused' });
});

it('treats an unbound decimal as local only on a chainless node', async () => {
  const { api, check, live } = replica();
  api.resolveRfc64PrivateReadRosterV1.mockReturnValue(undefined);
  api.discovery.mockResolvedValue({ kind: 'registered', provenance: 'numeric-id', onChainId: 22n });
  live.mockRejectedValue(new Error('chain unavailable'));
  expect(await check('22')).toMatchObject({ outcome: 'unavailable' });
  Object.assign(api, { chain: new NoChainAdapter() });
  api.keepsContextGraphLocally.mockReturnValue(false);
  api.contextGraphExists.mockResolvedValue(false);
  expect(await check('22')).toEqual({ outcome: 'refused' });
  api.keepsContextGraphLocally.mockReturnValue(true);
  api.contextGraphExists.mockResolvedValue(true);
  expect(await check('22')).toEqual({ outcome: 'ok', authority: 'legacy-local', accessPolicy: 'public', onChainId: null });
});

it('confirms finalized absence at the head and stops at the first current roster refusal', async () => {
  const { check, lookup, live } = replica();
  expect(await check()).toEqual({ outcome: 'ok', accessPolicy: 'private', authority: 'rfc64-private', onChainId: null });
  expect(lookup).toHaveBeenCalledTimes(2);
  lookup.mockResolvedValue(17n);
  live.mockResolvedValue({ active: true, accessPolicy: 1, participantAgents: [] });
  expect(await check()).toEqual({ outcome: 'refused' });
  expect(live).toHaveBeenCalledTimes(1);
  expect(lookup).toHaveBeenCalledTimes(3);
});

it('requires a usable current lookup and propagates chain uncertainty', async () => {
  const { api, check, lookup } = replica();
  lookup.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(0n);
  expect(await check()).toMatchObject({ outcome: 'unavailable' });
  expect(await check()).toMatchObject({ outcome: 'unavailable' });
  api.chain.resolveContextGraphIdsByNameHashes.mockResolvedValueOnce(new Map());
  expect(await check()).toMatchObject({ outcome: 'unavailable' });
  Reflect.deleteProperty(api.chain, 'resolveContextGraphIdsByNameHashes');
  expect(await check()).toMatchObject({ outcome: 'unavailable' });
});

it('rejects a same-commitment rebind during the last roster read', async () => {
  const { api, check, live } = replica();
  const nameHash = api.contextGraphNameCommitment(id);
  const subscription = { onChainId: '22', onChainHash: nameHash, subscribed: true };
  Object.assign(api, { resolveContextGraphNameHashBindingTarget: () => ({ localId: id, subscription, nameHash }) });
  Object.assign(api.chain, { getContextGraphNameHash: async () => nameHash });
  api.discovery.mockResolvedValue({ kind: 'registered', provenance: 'authoritative', onChainId: 22n });
  const grant = { active: true, accessPolicy: 1, participantAgents: [caller] };
  let finish!: () => void;
  live.mockResolvedValueOnce(grant).mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve(grant); }));
  const pending = check();
  await vi.waitFor(() => expect(live).toHaveBeenCalledTimes(2));
  subscription.onChainId = '33';
  finish();
  expect(await pending).toMatchObject({ outcome: 'unavailable' });
});

it.each([null, 12n])('withholds a positive finalized name when the current result becomes %s', async changed => {
  const { api, check, lookup, live } = replica();
  api.discovery.mockResolvedValue({ kind: 'registered', provenance: 'name-hash', onChainId: 9n });
  lookup.mockResolvedValueOnce(9n).mockResolvedValueOnce(changed);
  expect(await check()).toMatchObject({ outcome: 'unavailable', reason: 'chain-name-binding-unavailable' });
  expect(live).toHaveBeenCalledTimes(1);
});

it('distinguishes a missing or inactive slot from an unanswered authority read', async () => {
  const { api, check, live } = replica();
  api.discovery.mockResolvedValue({ kind: 'registered', provenance: 'numeric-id', onChainId: 999999n });
  live.mockResolvedValueOnce(null).mockResolvedValueOnce({ active: false }).mockRejectedValueOnce(new Error('timeout'));
  expect(await check('999999')).toEqual({ outcome: 'refused' });
  expect(await check('999999')).toEqual({ outcome: 'refused' });
  expect(await check('999999')).toMatchObject({ outcome: 'unavailable' });
});

it('requires agreement with explicit policy even after the resolver admits a public legacy read', async () => {
  const { api, check } = replica();
  api.resolveRfc64PrivateReadRosterV1.mockReturnValue(undefined);
  expect(await check()).toEqual({ outcome: 'ok', authority: 'legacy-local', accessPolicy: 'public', onChainId: null });
  api.getExplicitAccessPolicy = async () => 'private';
  expect(await check()).toMatchObject({ outcome: 'unavailable', dependency: 'local-state' });
});

it('refuses a negative liveness probe but leaves an unknown policy retryable', async () => {
  const { api, check } = replica();
  api.discovery.mockResolvedValue({ kind: 'registered', provenance: 'numeric-id', onChainId: 91n });
  Reflect.deleteProperty(api.chain, 'getContextGraphLiveAuthority');
  Object.assign(api.chain, {
    isContextGraphActiveOnChain: vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true),
  });
  expect(await check('91')).toEqual({ outcome: 'refused' });
  expect(await check('91')).toMatchObject({ outcome: 'unavailable' });
});

it('withholds legacy access when registration starts in the last explicit policy read', async () => {
  const { api, check } = replica();
  api.resolveRfc64PrivateReadRosterV1.mockReturnValue(undefined);
  let reads = 0;
  api.getExplicitAccessPolicy = async () => { reads++; return 'public'; };
  expect(await check()).toMatchObject({ outcome: 'ok', authority: 'legacy-local' });
  api.getExplicitAccessPolicy = async () => {
    if (--reads === 0) api.contextGraphRegistrationsInFlight.add(id);
    return 'public';
  };
  expect(await check()).toMatchObject({ outcome: 'unavailable' });
  expect(reads).toBe(0);
});

it('retains the classified chain outage from the post-roster registration read', async () => {
  const { api, check } = replica();
  api.resolveRfc64PrivateReadRosterV1.mockReturnValue(undefined);
  api.discovery.mockResolvedValueOnce({ kind: 'unregistered', unregisteredEvidence: 'local-create' })
    .mockResolvedValue({ kind: 'unavailable', reason: 'chain-name-binding-unavailable', dependency: 'chain' });
  Object.assign(api, { isPrivateContextGraph: async () => true });
  expect(await check()).toMatchObject({ outcome: 'unavailable', source: 'registered-chain',
    reason: 'chain-name-binding-unavailable', dependency: 'chain' });
});

it.each([42n, 73n])('distinguishes decimal custody keys from literal numeric names bound to slot %s', async slot => {
  const { api, check, live } = replica();
  const subscription = { coreHosted: true, onChainId: String(slot) };
  api.subscribedContextGraphs.set('42', subscription);
  const name = vi.fn().mockResolvedValue(NAME_HASH);
  Object.assign(api.chain, { getContextGraphNameHash: name });
  Object.assign(api, { resolveContextGraphNameHashBindingTarget: () => ({ localId: '42', subscription }) });
  api.discovery.mockResolvedValue({ kind: 'registered', provenance: 'authoritative', onChainId: slot });
  if (slot === 42n) {
    expect(await check('42')).toMatchObject({ outcome: 'ok', authority: 'registered-chain' });
    expect(name).not.toHaveBeenCalled();
    expect(live).toHaveBeenCalledTimes(2);
  } else {
    expect(await check('42')).toMatchObject({ outcome: 'unavailable' });
    expect(live).not.toHaveBeenCalled();
    name.mockResolvedValue(api.contextGraphNameCommitment.call(api as unknown as DKGAgent, '42'));
    expect(await check('42')).toMatchObject({ outcome: 'ok', authority: 'registered-chain' });
  }
});
