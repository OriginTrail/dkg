// SPDX-License-Identifier: Apache-2.0
import { expect, it, vi } from 'vitest';
import { ContextGraphMethods } from '../../chain/src/evm-adapter-context-graph.js';
import { EvmContextGraphNameHashResolver } from '../../chain/src/evm-context-graph-name-hash-resolver.js';
import { NAME_HASH } from './context-graph-registration-binding.fixture.js';
import type { DKGAgent } from '../src/dkg-agent.js';
import { ContextGraphRegistryMethods } from '../src/dkg-agent-cg-registry.js';
import { JoinRequestMethods } from '../src/dkg-agent-join.js';
import { checkCallerReadAccess } from '../src/context-graph-read-observation.js';
import { caller, id, replica } from './context-graph-read.fixture.js';

it('restarts a pending scalar lookup through the strict registry and EVM batch adapter', async () => {
  const { api, check } = replica();
  const key = NAME_HASH.toLowerCase();
  api.contextGraphNameCommitment = () => key;
  let finish!: (value: null) => void;
  const stale = new Promise<null>(resolve => { finish = resolve; });
  const load = vi.fn().mockResolvedValue(22n).mockReturnValueOnce(stale);
  const resolver = new EvmContextGraphNameHashResolver({
    source: { currentSlotRevision: 0, invalidate: vi.fn(), resolve: load, resolveMany: async () => new Map([[key, 22n]]) },
  });
  Object.assign(api.chain, {
    getContextGraphNameHashResolver: () => resolver,
    resolveContextGraphIdsByNameHashes: ContextGraphMethods.prototype.resolveContextGraphIdsByNameHashes,
  });
  const pending = resolver.resolve(key);
  await vi.waitFor(() => expect(load).toHaveBeenCalledOnce());
  try {
    expect(await check()).toMatchObject({ outcome: 'ok', onChainId: 22n });
  } finally {
    finish(null);
  }
  await expect(pending).resolves.toBe(22n);
  expect(load).toHaveBeenCalledTimes(2);
});

it('aborts a queued fallback roster read and discards a late grant', async () => {
  const { api, live } = replica();
  const controller = new AbortController();
  api.discovery.mockResolvedValue({ kind: 'registered', provenance: 'numeric-id', onChainId: 9n });
  live.mockResolvedValue({ active: true, accessPolicy: 1 });
  let finish!: (agents: string[]) => void;
  const roster = vi.fn((_id: bigint, _options: { signal: AbortSignal }) =>
    new Promise<string[]>(resolve => { finish = resolve; }));
  Object.assign(api.chain, { getContextGraphParticipantAgents: roster });
  const pending = checkCallerReadAccess(api as unknown as DKGAgent, '9', caller, controller.signal);
  await vi.waitFor(() => expect(roster).toHaveBeenCalledTimes(1));
  const { signal } = roster.mock.calls[0][1];
  expect(signal.aborted).toBe(false);
  controller.abort();
  expect(signal.aborted).toBe(true);
  finish([caller]);
  expect(await pending).toMatchObject({ outcome: 'unavailable' });
  expect(live).toHaveBeenCalledTimes(1);
});

it('propagates registration cancellation through the real local-create status lookup', async () => {
  const controller = new AbortController();
  const query = vi.fn((_text: string, { signal }: { signal: AbortSignal }) => new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  }));
  const registry = Object.assign(Object.create(ContextGraphRegistryMethods.prototype), {
    resolveContextGraphNameHashBindingTarget: () => null, store: { query },
    localContextGraphProvenance: { hasLocalCreate: () => true }, subscribedContextGraphs: new Map(),
  });
  const pending = registry.resolveContextGraphRegistrationBinding(id, { signal: controller.signal });
  await vi.waitFor(() => expect(query).toHaveBeenCalledTimes(1));
  const signal = query.mock.calls[0][1].signal;
  expect(signal.aborted).toBe(false);
  controller.abort();
  expect(signal.aborted).toBe(true);
  expect(await pending).toMatchObject({ kind: 'unavailable' });
});

it('passes cancellation to requester-state storage and refuses to cache a late result', async () => {
  const controller = new AbortController();
  const cache = new Map();
  const query = vi.fn(async (_text: string, { signal }: { signal: AbortSignal }) => {
    expect(signal).toBe(controller.signal);
    controller.abort(new Error('disconnected'));
    return { type: 'bindings', bindings: [{ status: '"approved"', generation: '0x' + '11'.repeat(32) }] };
  });
  const agent = { store: { query }, requesterJoinStateCache: () => cache } as unknown as DKGAgent;
  await expect(JoinRequestMethods.prototype.readRequesterJoinRequestState.call(agent, id, caller, controller.signal))
    .rejects.toThrow('disconnected');
  expect(query).toHaveBeenCalledOnce();
  expect(cache.size).toBe(0);
});
