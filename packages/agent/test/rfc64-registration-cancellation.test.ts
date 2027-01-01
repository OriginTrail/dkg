import { expect, it, vi } from 'vitest';
import type { DKGAgent } from '../src/index.js';
import { ContextGraphRegistryMethods } from '../src/dkg-agent-cg-registry.js';
import { Rfc64CatalogMethods } from '../src/dkg-agent-rfc64-catalog.js';

function localGraph(query: ReturnType<typeof vi.fn>) {
  const run = vi.fn();
  const agent = Object.assign(Object.create(ContextGraphRegistryMethods.prototype), {
    localContextGraphProvenance: { hasLocalCreate: () => true },
    subscribedContextGraphs: new Map(), store: { query },
    readRfc64RegisteredAuthoritySnapshotV1: Rfc64CatalogMethods.prototype.readRfc64RegisteredAuthoritySnapshotV1,
  }) as DKGAgent;
  Object.defineProperty(agent, 'rfc64AuthorityReadCoordinatorV1', { value: { run } });
  return { agent, run };
}

it('a cancelled RFC64 authority check never queues a local marker read', async () => {
  const query = vi.fn();
  const { agent, run } = localGraph(query);
  const reason = new Error('cancelled');
  await expect(agent.readRfc64RegisteredAuthoritySnapshotV1('local', AbortSignal.abort(reason))).rejects.toBe(reason);
  expect(query).not.toHaveBeenCalled();
  expect(run).not.toHaveBeenCalled();
});

it.each(['outer', 'coordinated'])('propagates cancellation to the %s registration read and ignores a late marker', async phase => {
  const controller = new AbortController();
  const reason = new Error('read deadline');
  const query = vi.fn(async () => {
    controller.abort(reason);
    return { type: 'bindings', bindings: [{ status: '"unregistered"' }] };
  });
  const { agent, run } = localGraph(query);
  const pending = phase === 'outer'
    ? agent.readRfc64RegisteredAuthoritySnapshotV1('local', controller.signal)
    : agent.resolveFinalizedContextGraphAuthorityTargetV1('local', { signal: controller.signal });
  await expect(pending).rejects.toBe(reason);
  expect(query).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ signal: controller.signal }));
  expect(run).not.toHaveBeenCalled();
});
