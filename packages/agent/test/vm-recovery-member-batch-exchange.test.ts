/**
 * A member of a private graph fetches several assets that it misses. The owner's handler and the member's pass,
 * exchange, checks and store are the real ones, so the counts are those of two nodes.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { VmReconcileSchedulingRuntime } from '../src/vm-reconcile-dispatcher.js';
import type { SyncRequestEnvelope } from '../src/sync/auth/request-build.js';
import { createMember, stopMembers } from './_helpers/vm-recovery-member.js';

beforeEach(() => { vi.stubEnv('DKG_EXACT_BATCH_STREAM_ENABLED', '0'); });
afterEach(async () => { await stopMembers(); vi.unstubAllEnvs(); vi.restoreAllMocks(); });

const upTo = (count: number, from = 0) => Array.from({ length: count - from }, (_, index) => index + from);
const several = (request: { assetUals?: readonly string[] }) => (request.assetUals?.length ?? 0) > 1;
const reads = (m: Awaited<ReturnType<typeof createMember>>) => [...m.chainReads.calls.values()].reduce((sum, calls) => sum + calls, 0);

describe('what a pass asks the owner for', () => {
  it('asks for the first asset alone and then for the rest in one exchange', async () => {
    const m = await createMember({ assets: 10 });
    await m.pass();
    expect(await m.held()).toEqual(upTo(10));
    expect(m.asked()).toEqual([[0], upTo(10, 1)]);
    expect(m.requests()).toBe(6);
  });

  it('sends an owner of an older version nothing that a request for one asset does not have', async () => {
    const sent: SyncRequestEnvelope[] = [];
    const m = await createMember({ assets: 10, answer: async (request, own) => { sent.push(request); return own(); } });
    await m.pass();
    const fields = (requests: SyncRequestEnvelope[]) => new Set(requests.flatMap((request) => Object.keys(request)));
    const known = fields(sent.filter((request) => !several(request)));
    expect(sent.some(several)).toBe(true);
    expect([...fields(sent.filter(several))].filter((field) => !known.has(field))).toEqual([]);
  });

  it('brings thirty assets in three passes, with fewer requests and chain reads than one by one', async () => {
    const m = await createMember({ assets: 30 });
    expect(await m.passes(3)).toBe(3);
    expect(await m.held()).toEqual(upTo(30));
    expect(m.requests()).toBe(18);
    // One by one: 147 reads in 87 requests.
    expect(reads(m)).toBeLessThanOrEqual(147);
    expect(m.chainReads.requests).toBeLessThanOrEqual(87);
  });

  it('asks for no more rows at once than fit one page, and for a large asset alone', async () => {
    const m = await createMember({ assets: 10, rowsOf: (ordinal) => ordinal === 9 ? 600 : 100 });
    await m.pass();
    expect(await m.held()).toEqual(upTo(10));
    expect(m.asked()).toEqual([[0], [1, 2, 3, 4], [5, 6, 7, 8], [9]]);
  });

  it.each([1, 2])('takes three requests an asset and reads no size when %s is missing', async (assets) => {
    const m = await createMember({ assets });
    await m.pass();
    expect(await m.held()).toEqual(upTo(assets));
    expect(m.asked()).toEqual(upTo(assets).map((ordinal) => [ordinal]));
    expect(m.requests()).toBe(3 * assets);
    expect(m.chainReads.calls.get('size') ?? 0).toBe(0);
  });

  it('asks one by one while the chain does not tell the sizes', async () => {
    const m = await createMember({ assets: 4 });
    vi.spyOn(m.chain, 'getKnowledgeAssetUpdateContext').mockRejectedValue(new Error('no answer'));
    await m.pass();
    expect(await m.held()).toEqual(upTo(4));
    expect(m.asked()).toEqual([[0], [1], [2], [3]]);
  });

  it('plans the exchanges of a public graph by its byte sizes, as before', async () => {
    const m = await createMember({ assets: 10, privateGraph: false, rowsOf: () => 100 });
    await m.pass();
    expect(await m.held()).toEqual(upTo(10));
    expect(m.asked()).toEqual([[0], upTo(10, 1)]);
  });

  it('asks for nothing more in a pass whose first asset the owner did not deliver', async () => {
    const m = await createMember({ assets: 10, answer: async () => { throw new Error('connection reset'); } });
    await m.pass();
    expect(m.asked().every((ordinals) => ordinals.length === 1)).toBe(true);
    expect(await m.held()).toEqual([]);
  });
});

describe('an asset that does not come', () => {
  const places = [['first', 0], ['second', 1], ['middle', 5], ['last', 9]] as const;

  it.each(places)('costs the others one round at most when the chain has another version of the %s', async (_name, bad) => {
    const m = await createMember({ assets: 10, otherOnChain: [bad] });
    await m.passes(2);
    expect(await m.held()).toEqual(upTo(10).filter((ordinal) => ordinal !== bad));
    const soFar = m.asked();
    // It went along with others once at most, and those that are here are not asked for again.
    expect(soFar.filter((ordinals) => ordinals.length > 1 && ordinals.includes(bad)).length).toBeLessThanOrEqual(1);
    await m.pass();
    expect(m.asked().slice(soFar.length).flat().every((ordinal) => ordinal === bad)).toBe(true);
  });

  it('goes after the others, and never along with them, once it failed alone', async () => {
    const m = await createMember({ assets: 10, otherOnChain: [5] });
    let now = 1_000_000;
    m.internal.vmReconcileRotationNow = () => now;
    await m.pass(5);
    expect(m.asked()).toEqual([[5]]);
    // Long enough for the pause of the asset to be over.
    now += 3_600_000;
    await m.pass();
    expect(await m.held()).toEqual(upTo(10).filter((ordinal) => ordinal !== 5));
    expect(m.asked().slice(1)).toEqual([[0], [1, 2, 3, 4, 6, 7, 8, 9], [5]]);
  });

  it.each(places)('costs the others nothing when the owner does not have the %s', async (_name, bad) => {
    const m = await createMember({ assets: 10, absent: [bad] });
    await m.passes(2);
    expect(await m.held()).toEqual(upTo(10).filter((ordinal) => ordinal !== bad));
  });

  it.each(places)('stores the others when the rows of the %s are not those that were published', async (_name, bad) => {
    const m = await createMember({ assets: 10, damaged: [bad] });
    await m.passes(2);
    expect(await m.held()).toEqual(upTo(10).filter((ordinal) => ordinal !== bad));
  });

  it('is asked for alone until it is here, and then travels no differently from any other', async () => {
    const m = await createMember({ assets: 12, absent: [5] });
    await m.pass();
    expect(m.asked()).toEqual([[0], upTo(10, 1)]);
    const missing = m.assets[5]!;
    await m.ownerStore.insert([...missing.metadata, ...missing.rows]);
    await m.pass();
    expect(await m.held()).toEqual(upTo(12));
    expect(m.asked().slice(2).filter((ordinals) => ordinals.includes(5))).toEqual([[5]]);
    expect(m.internal.vmReconcileRotationPolicy.goesAlone({ localCgId: m.graphId, onChainCgId: m.onChainId, ordinal: 5 })).toBe(false);
  });

  it('goes alone in the next pass when the exchange for several breaks off', async () => {
    const m = await createMember({ assets: 10, answer: async (request, own) => {
      if (several(request)) throw new Error('connection reset');
      return own();
    } });
    await m.pass();
    expect(await m.held()).toEqual([0]);
    await m.pass();
    expect(await m.held()).toEqual(upTo(10));
    expect(m.asked()).toEqual([[0], upTo(10, 1), ...upTo(10, 1).map((ordinal) => [ordinal])]);
  });
});

describe('an owner that has none of the others', () => {
  it('is not asked again for any of them in the next pass, as after asking one by one', async () => {
    const m = await createMember({ assets: 10, absent: upTo(10, 1) });
    await m.pass();
    await m.pass();
    expect(await m.held()).toEqual([0]);
    expect(new Set(m.asked().flat()).size).toBe(m.asked().flat().length);
  });
});

describe('what an exchange may hold in memory', () => {
  // A literal may have 60,000 bytes. 450 of them stay below the 32 MiB that an exchange for one asset may hold.
  const text = 'x'.repeat(59_000);
  const valueOf = (ordinal: number, row: number) => `${ordinal}-${row}-${text}`;

  it('brings nine assets of the longest literals together, over several pages', async () => {
    const m = await createMember({ assets: 10, rowsOf: () => 50, valueOf });
    await m.pass();
    expect(await m.held()).toEqual(upTo(10));
    expect(m.asked()).toEqual([[0], upTo(10, 1)]);
  });

  it('ends an exchange for several that brings more than that, and gets each of them alone', async () => {
    const m = await createMember({ assets: 10, rowsOf: () => 70, valueOf, countedLeaves: 50 });
    await m.pass();
    expect(await m.held()).toEqual([0]);
    expect(m.asked()).toEqual([[0], upTo(10, 1)]);
    await m.pass();
    expect(await m.held()).toEqual(upTo(10));
    expect(m.asked().slice(2)).toEqual(upTo(10, 1).map((ordinal) => [ordinal]));
  });
});

it('a graph with one missing asset waits for one pass of a graph with thirty, and no longer than for ten single ones', async () => {
  const order: string[] = [];
  const count = (name: string) => async (_request: unknown, own: () => Promise<Uint8Array>) => { order.push(name); return own(); };
  const graphs = { many: await createMember({ assets: 30, answer: count('many') }), one: await createMember({ assets: 1, answer: count('one') }) };
  const passes: string[] = [];
  const runtime = new VmReconcileSchedulingRuntime<void>(async (key) => {
    passes.push(key);
    const graph = graphs[key as keyof typeof graphs];
    if (passes.length === 1) runtime.continueLive('one');
    await graph.pass();
    if ((await graph.held()).length < graph.assets.length) runtime.continueLive(key);
  }, () => undefined, { concurrency: 1 });
  try {
    runtime.continueLive('many');
    await vi.waitFor(async () => {
      expect(await graphs.many.held()).toHaveLength(30);
      expect(await graphs.one.held()).toHaveLength(1);
    }, { timeout: 20_000 });
    await runtime.waitForIdle();
  } finally { await runtime.close(); }
  expect(passes).toEqual(['many', 'one', 'many', 'many']);
  expect(order.indexOf('one')).toBeLessThanOrEqual(40);
});
