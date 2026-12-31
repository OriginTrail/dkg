// SPDX-License-Identifier: Apache-2.0
/**
 * A share that reached a node through its author's signed list alone has no
 * share operation there. The node applies its own time limit to it, counted
 * from the arrival, and the author's next list does not bring it back.
 */
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import {
  STORAGE_ACK_LEDGER_GRAPH, STORAGE_ACK_LEDGER_PREDICATES, TripleStoreAsyncLiftPublisher, workspacePublicQuadsDigest, xsdDateTimeLiteral,
} from '@origintrail-official/dkg-publisher';
import type { Quad } from '@origintrail-official/dkg-storage';
import { describe, expect, it, vi } from 'vitest';

import { kaVmPublishRequest } from '../../../scripts/testing/ka-vm-publish.js';
import { listedContentOfKeptRowV1 } from '../src/internal/later-share-than-listed.js';
import { runQueuedPublish } from '../src/late-publish-record.js';
import { dropFromMemory, keepTransactionInMemory } from '../src/late-publish-store.js';
import { RFC64_LISTED_ARRIVAL_DIRECTORY_NAME_V1, type ListedArrivalsV1 } from '../src/rfc64/listed-arrival-store-v1.js';
import type { Rfc64PersistenceV1 } from '../src/rfc64/persistence-v1.js';
import { AUTHOR, AUTHOR_WALLET, CONTEXT_GRAPH_ID } from './support/rfc64-local-catalog-repair-fixture.js';
import {
  graphOf, ualOf, SHARED_META, DKG, UNSETTLED, DAY, persistenceOf, quad, contentOf, sealPlaceOf, hold, author, member, type PolicyHolder, type Member,
  stop, startAgain, both, REMOVED,
} from './support/listed-copy-nodes.js';
import { timerTurn } from './_helpers/timer-turn.js';

describe('a share that came through its author\'s list alone', () => {
  it('goes when its time is over, and the next lists do not bring it back', async () => {
    const from = await author();
    const node = await member(from.agent);
    await node.receive(await from.share(1, 'old'));
    expect(await node.cleanUp(DAY)).toEqual([]);
    expect([await node.has(), node.states()]).toEqual([both(1), { 1: 'here' }]);

    expect(await node.cleanUp()).toEqual([REMOVED(1)]);
    expect([await node.has(), node.states()]).toEqual([both(), { 1: 'expired' }]);

    const second = await from.share(2, 'later');
    await expect(node.receive(second)).resolves.toMatchObject({ appliedHeadStatus: 'applied', inventoryRowCount: 2 });
    expect(await node.has()).toEqual(both(2));
    // A longer limit, or none, does not bring it back either; nor does the same list again.
    expect(await node.cleanUp(DAY)).toEqual([]);
    await node.receive(second);
    expect([await node.has(), node.states()]).toEqual([both(2), { 1: 'expired', 2: 'here' }]);
  }, 60_000);

  it('counts its time from its arrival, and a new list does not renew it', async () => {
    const from = await author();
    const node = await member(from.agent);
    // The author finished it long ago; here it is new.
    const first = await from.share(1, 'old', new Date(Date.now() - 90 * DAY));
    const before = Date.now();
    await node.receive(first);
    const after = Date.now();
    await node.cleanUp(DAY);
    const { arrivedAt } = node.kept()!.entries[0]!;
    expect(arrivedAt).toBeGreaterThanOrEqual(before);
    expect(arrivedAt).toBeLessThanOrEqual(after);
    expect(await node.has()).toEqual(both(1));

    await node.receive(await from.share(2, 'later'));
    await node.cleanUp(DAY);
    expect(node.kept()!.entries.map(entry => entry.arrivedAt === arrivedAt)).toEqual([true, false]);
  }, 60_000);

  it('arrives again when its author makes it again, also on a node that missed the lists in between', async () => {
    const from = await author();
    const [here, away] = [await member(from.agent), await member(from.agent)];
    const first = await from.share(1, 'same', new Date(Date.now() - DAY));
    for (const node of [here, away]) {
      await node.receive(first);
      await node.cleanUp();
      expect(await node.has()).toEqual(both());
    }
    await here.receive(await from.without(1));
    expect(here.states()).toEqual({ 1: 'expired' });

    const again = await from.share(1, 'same');
    for (const node of [here, away]) {
      await node.receive(again);
      expect(await node.has()).toEqual(both(1));
      await node.cleanUp(DAY);
      expect(node.states()).toEqual({ 1: 'here' });
      expect(await node.has()).toEqual(both(1));
    }
  }, 60_000);

  it('still gives a published asset to verifiable memory after it has expired', async () => {
    const from = await author();
    const node = await member(from.agent);
    const list = await from.share(1, 'old');
    await node.receive(list);
    await node.cleanUp();
    let content: readonly Quad[] | undefined;
    let digest: string | undefined;
    await node.receive(list, async (plan) => {
      content = listedContentOfKeptRowV1(plan.rows[0]!.sealBinding);
      digest = plan.rows[0]!.publicQuadsDigest;
    });
    expect(content?.map(({ object }) => object).sort()).toEqual(contentOf(1, 'old').map(({ object }) => object).sort());
    expect(digest).toBe(workspacePublicQuadsDigest([...content!]));
    expect(await node.has()).toEqual(both());
  }, 60_000);

  it('stays out over a restart, and after a time without any list of the author', async () => {
    const from = await author();
    const node = await member(from.agent);
    const list = await from.share(1, 'old');
    await node.receive(list);
    await node.cleanUp();
    const { rootPath, inventory, listedArrivals } = persistenceOf(node.agent);
    const directory = join(rootPath, RFC64_LISTED_ARRIVAL_DIRECTORY_NAME_V1);
    const [file, ...more] = await readdir(directory);
    expect(more).toEqual([]);
    // As in the registration of a graph: the list under the old scope ends first.
    const [head] = inventory.listAppliedCatalogHeadsV1();
    inventory.deleteAppliedCatalogHeadV1({ ...head!, expectedCurrentCatalogHeadDigest: head!.currentCatalogHeadDigest });
    await node.cleanUp();
    expect(node.kept()).toEqual(expect.objectContaining({ heads: {}, endedAt: expect.any(Number) }));

    await stop(node);
    const restarted = await startAgain(from.agent, node);
    expect(await readFile(join(directory, file!), 'utf8')).toContain('"expired"');
    await restarted.receive(list);
    expect(await restarted.has()).toEqual(both());
    await restarted.cleanUp();
    expect(restarted.kept()).toMatchObject({ endedAt: null, entries: [{ state: 'expired' }] });
    expect(listedArrivals).not.toBe(persistenceOf(restarted.agent).listedArrivals);

    // Without a list for long enough, nothing is kept.
    const again = persistenceOf(restarted.agent);
    const [last] = again.inventory.listAppliedCatalogHeadsV1();
    again.inventory.deleteAppliedCatalogHeadV1({ ...last!, expectedCurrentCatalogHeadDigest: last!.currentCatalogHeadDigest });
    await again.listedArrivals.put({ ...restarted.kept()!, heads: {}, endedAt: Date.now() - 31 * DAY } as ListedArrivalsV1);
    await restarted.cleanUp();
    expect(await readdir(directory)).toEqual([]);
  }, 60_000);

  it('goes with the share that the node got directly, and a later share of the asset stays', async () => {
    const from = await author();
    const [same, later] = [await member(from.agent), await member(from.agent)];
    const old = new Date(Date.now() - 40 * DAY);
    const first = await from.share(1, 'old', old);
    for (const node of [same, later]) {
      await hold(node.agent, 1, 'old', old);
      await node.receive(first);
    }
    // The share is 40 days old, and its row has only just arrived.
    expect(await same.cleanUp(30 * DAY)).toEqual([expect.stringContaining('evicted 1 expired operation(s)')]);
    expect([await same.has(), same.states()]).toEqual([both(), { 1: 'expired' }]);
    await same.receive(await from.share(2, 'other'));
    expect(await same.has()).toEqual(both(2));

    // The next share of the name came with a list, while the records of the first are still there.
    const next = await from.share(1, 'new');
    await later.receive(next);
    await later.cleanUp(30 * DAY);
    expect(later.states()).toEqual({ 1: 'here', 2: 'here' });
    await later.receive(await from.share(3, 'third'));
    expect(await later.text(1)).toEqual(['"new"']);
  }, 60_000);
});

describe('a listed copy stays', () => {
  const recent = () => new Date(Date.now() + 60_000);
  const markNamed = (id: string, entity: string): Quad[] => [
    quad(SHARED_META, `urn:op:${id}`, 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type', `${DKG}WorkspaceOperation`),
    quad(SHARED_META, `urn:op:${id}`, `${DKG}publishedAt`, xsdDateTimeLiteral(recent())),
    quad(SHARED_META, `urn:op:${id}`, `${DKG}rootEntity`, entity),
  ];
  const sent = { txHash: `0x${'1'.padStart(64, '0')}`, signedAtMs: Date.now(), request: { kaUal: ualOf(1) } as never };
  const unsettled = [
    quad(UNSETTLED, `${UNSETTLED}:${sent.txHash}`, `${UNSETTLED}:ual`, `"${ualOf(1)}"`),
    quad(UNSETTLED, `${UNSETTLED}:${sent.txHash}`, `${UNSETTLED}:record`, `"${Buffer.from(JSON.stringify(sent)).toString('base64url')}"`),
  ];
  const reasons: Array<[string, (node: Member) => Promise<unknown>]> = [
    ['while an operation and a head describe the asset', node => hold(node.agent, 1, 'old', new Date(0), recent())],
    ['while an operation without a head names the asset', node => node.store.insert([
      quad(SHARED_META, 'urn:op:alone', `${DKG}kaUal`, ualOf(1)), quad(SHARED_META, 'urn:op:alone', `${DKG}publishedAt`, xsdDateTimeLiteral(recent()))])],
    ['when a share from 10.0.6 or earlier names its entity', node => node.store.insert(markNamed('older', 'https://example.org/1'))],
    ['while this node still owes the copy it signed for', node => node.store.insert([
      quad(SHARED_META, 'urn:op:signed', `${DKG}kaUal`, ualOf(1)),
      quad(SHARED_META, 'urn:op:signed', `${DKG}shareOperationId`, '"storage-ack-1"'),
      quad(SHARED_META, 'urn:op:signed', `${DKG}publicQuadsDigest`, `"${workspacePublicQuadsDigest(contentOf(1, 'old'))}"`),
      quad(STORAGE_ACK_LEDGER_GRAPH, 'urn:op:signed', STORAGE_ACK_LEDGER_PREDICATES.signedAt, xsdDateTimeLiteral(new Date())),
      quad(STORAGE_ACK_LEDGER_GRAPH, 'urn:op:signed', STORAGE_ACK_LEDGER_PREDICATES.kaUal, ualOf(1)),
      quad(STORAGE_ACK_LEDGER_GRAPH, 'urn:op:signed', STORAGE_ACK_LEDGER_PREDICATES.assertionVersion, '"1"^^<http://www.w3.org/2001/XMLSchema#integer>'),
    ])],
    ['while a transaction of the asset is not settled', node => node.store.insert(unsettled)],
    ['while a transaction that the store did not take is not settled', async node => keepTransactionInMemory(node.store, sent)],
    ['when that transaction goes into the store while it is looked for', async (node) => {
      keepTransactionInMemory(node.store, sent);
      const query = node.store.query.bind(node.store);
      vi.spyOn(node.store, 'query').mockImplementation(async (sparql, options) => {
        const answer = await query(sparql, options);
        if (options?.source === 'agent.latePublish.records') {
          await node.store.insert(unsettled);
          dropFromMemory(node.store, sent.txHash);
        }
        return answer;
      });
    }],
    ['while a queued publish of the asset is unfinished', node => new TripleStoreAsyncLiftPublisher(node.store).enqueueKnowledgeAssetVmPublish(
      kaVmPublishRequest({ contextGraphId: CONTEXT_GRAPH_ID, name: 'repair-1', agentAddress: AUTHOR, kaUal: ualOf(1), reservedUal: ualOf(1), shareOperationId: 'queued' }))],
    ['when its content is not the row\'s', node => node.store.insert([quad(graphOf(1), 'urn:something:else', 'urn:p', '"x"')])],
    ['when its seal is not the row\'s', node => node.store.insert([quad(sealPlaceOf(1).metaGraph, sealPlaceOf(1).subject, `${DKG}assertionFinalizedAt`, '"another"')])],
  ];

  it.each(reasons)('%s, beside one that goes', async (_why, arrange) => {
    const from = await author();
    const node = await member(from.agent);
    await from.share(1, 'old');
    await node.receive(await from.share(2, 'other'));
    await arrange(node);
    const before = await node.store.countQuads(graphOf(1));

    expect((await node.cleanUp()).join('|')).toContain(REMOVED(1));
    expect(await node.store.countQuads(graphOf(1))).toBe(before);
    expect((await node.has()).content).toEqual([1]);
    expect(node.states()).toEqual({ 1: 'here', 2: 'expired' });
  }, 60_000);

  it('not for a transaction that is over and only waits to be forgotten', async () => {
    const from = await author();
    const node = await member(from.agent);
    await node.receive(await from.share(1, 'old'));
    await node.store.insert(unsettled);
    vi.spyOn(node.agent, 'recordVersionConfirmed').mockResolvedValue(false);
    await node.cleanUp();
    expect(await node.has()).toEqual(both(1));

    Object.assign(node.agent['chain'], { resolvePublishTransaction: async () => ({ status: 'reverted' }) });
    await timerTurn(node.agent);
    expect(await node.store.countQuads(UNSETTLED)).toBe(2);
    await node.cleanUp();
    expect([await node.has(), node.states()]).toEqual([both(), { 1: 'expired' }]);
  }, 60_000);

  it('while this node publishes the asset, and goes after that', async () => {
    const from = await author();
    const node = await member(from.agent);
    await node.receive(await from.share(1, 'old'));
    await runQueuedPublish(node.agent, ualOf(1), async () => { await node.cleanUp(); });
    expect([await node.has(), node.states()]).toEqual([both(1), { 1: 'here' }]);
    await node.cleanUp();
    expect(await node.has()).toEqual(both());
  }, 60_000);

  it('while its transaction waits, also when a list has later content for it, which arrives after that', async () => {
    const from = await author();
    const node = await member(from.agent);
    await node.receive(await from.share(1, 'old'));
    const noted = vi.spyOn(persistenceOf(node.agent).listedArrivals, 'noteArrival');
    const arrived = () => noted.mock.calls.map(([, kaUal]) => kaUal);
    keepTransactionInMemory(node.store, sent);
    await from.share(2, 'other');
    const list = await from.share(1, 'later');
    await expect(node.receive(list)).rejects.toThrow('waits for the result');
    expect([await node.text(1), await node.text(2)]).toEqual([['"old"'], ['"other"']]);
    // What has not been written has not arrived.
    expect(arrived()).toEqual([ualOf(2)]);
    await node.cleanUp();
    expect([await node.text(1), await node.text(2)]).toEqual([['"old"'], []]);

    dropFromMemory(node.store, sent.txHash);
    await node.receive(list);
    expect(await node.text(1)).toEqual(['"later"']);
    expect(arrived()).toEqual([ualOf(2), ualOf(1)]);
    await node.cleanUp();
    await node.receive(list);
    expect(await node.has()).toEqual(both());
  }, 60_000);

  it.each([['no', false], ['a', true]])('for its whole time from when it is written, if it waited for a publish, with %s round before that', async (_what, round) => {
    const from = await author();
    const node = await member(from.agent);
    await node.receive(await from.share(1, 'old'));
    await node.cleanUp(DAY);
    keepTransactionInMemory(node.store, sent);
    const list = await from.share(1, 'later');
    await expect(node.receive(list)).rejects.toThrow('waits for the result');
    if (round) await node.cleanUp(DAY);
    await new Promise(resolve => setTimeout(resolve, 50));

    dropFromMemory(node.store, sent.txHash);
    const written = Date.now();
    await node.receive(list);
    await node.cleanUp(DAY);
    expect(await node.text(1)).toEqual(['"later"']);
    const { entries } = node.kept()!;
    expect(entries).toHaveLength(1);
    expect(entries[0]!.arrivedAt).toBeGreaterThanOrEqual(written);
    // And the same list again does not renew it.
    await node.receive(list);
    await node.cleanUp(DAY);
    expect(node.kept()!.entries).toEqual(entries);
  }, 60_000);

  it('when its author\'s key is on this node, and none that had expired stays out then', async () => {
    const from = await author();
    const [own, member2] = [await member(from.agent), await member(from.agent)];
    const list = await from.share(1, 'old');
    const isOwn = (node: Member) => vi.spyOn(node.agent, 'listLocalAgents').mockReturnValue([{ agentAddress: AUTHOR_WALLET.address }] as never);
    isOwn(own);
    await own.receive(list);
    expect(await own.cleanUp()).toEqual([]);
    expect([await own.has(), own.kept()]).toEqual([both(1), undefined]);

    await member2.receive(list);
    await member2.cleanUp();
    isOwn(member2);
    await member2.cleanUp();
    await member2.receive(list);
    expect(await member2.has()).toEqual(both(1));
  }, 60_000);

  it.each([['private', { policy: { accessPolicy: 1 } }], ['not known yet', undefined]])('when the policy of the graph is %s', async (_what, accepted) => {
    const from = await author();
    const node = await member(from.agent);
    await node.receive(await from.share(1, 'old'));
    const service = (node.agent as unknown as PolicyHolder).rfc64PublicCatalogServiceV1;
    const policy = vi.spyOn(service, 'acceptedPolicySnapshot').mockImplementation(() => {
      return accepted ?? null;
    });
    expect(await node.cleanUp()).toEqual([]);
    expect(await node.cleanUp()).toEqual([]);
    // What is left out is not read again in each round.
    expect(policy).toHaveBeenCalledTimes(accepted === undefined ? 2 : 1);
    expect([await node.has(), node.kept()]).toEqual([both(1), undefined]);
  }, 60_000);

  it('when nothing expires on this node', async () => {
    const from = await author();
    const node = await member(from.agent);
    await node.receive(await from.share(1, 'old'));
    await node.cleanUp(0);
    expect(await node.has()).toEqual(both(1));
  }, 60_000);
});

describe('a round over listed copies that is cut short', () => {
  async function due() {
    const from = await author();
    const node = await member(from.agent);
    await from.share(1, 'old');
    const list = await from.share(2, 'other');
    await node.receive(list);
    await node.cleanUp(DAY);
    return { from, node, list };
  }

  it.each([
    'agent.listedCopies.described', 'publisher.expiredShare.inSharedMemory', 'publisher.expiredShare.publishJobs',
    'agent.latePublish.records', 'agent.expiredInventoryRow.olderOperation', 'rfc64-public-catalog-signed-copy', 'rfc64-public-catalog-transition-snapshot',
  ])('removes nothing when a read fails (%s), and the next one goes on', async (failing) => {
    const { node } = await due();
    const query = node.store.query.bind(node.store);
    const asked: string[] = [];
    const spy = vi.spyOn(node.store, 'query').mockImplementation(async (text, options) => {
      if (options?.source === failing) { asked.push(failing); throw new Error('store is busy'); }
      return query(text, options);
    });
    const lines = await node.cleanUp();
    expect(asked).not.toEqual([]);
    expect(lines).toEqual([expect.stringMatching(/^SWM cleanup: 1 signed list\(s\) had no complete turn.*/)]);
    expect(await node.has()).toEqual(both(1, 2));
    spy.mockRestore();
    expect(await node.cleanUp()).toEqual([REMOVED(2)]);
    expect([await node.has(), node.states()]).toEqual([both(), { 1: 'expired', 2: 'expired' }]);
  }, 60_000);

  it.each([
    ['a file of the list is missing', (node: Member) =>
      vi.spyOn(persistenceOf(node.agent).controlObjects, 'getVerifiedObjectByDigest').mockResolvedValue(null)],
    ['the mark cannot be written', (node: Member) =>
      vi.spyOn(persistenceOf(node.agent).listedArrivals, 'put').mockRejectedValue(new Error('disk is full'))],
  ])('removes nothing when %s', async (_what, breakIt) => {
    const { node } = await due();
    // The control objects are a frozen view, so the node gets one of its own.
    const owner = node.agent as unknown as { rfc64PersistenceV1: Rfc64PersistenceV1 };
    const real = owner.rfc64PersistenceV1;
    owner.rfc64PersistenceV1 = { ...real, inventory: real.inventory, listedArrivals: real.listedArrivals, kaBundles: real.kaBundles,
      controlObjects: { ...real.controlObjects } } as Rfc64PersistenceV1;
    const broken = breakIt(node);
    expect(await node.cleanUp()).toEqual([expect.stringContaining('had no complete turn')]);
    expect([await node.has(), node.states()]).toEqual([both(1, 2), { 1: 'here', 2: 'here' }]);
    broken.mockRestore();
    owner.rfc64PersistenceV1 = real;
    await node.cleanUp();
    expect(await node.has()).toEqual(both());
  }, 60_000);

  it('leaves the marks and the store in step when it ends between two removals', async () => {
    const { from, node } = await due();
    const replace = node.store.replaceGraphAndSubject!.bind(node.store);
    let removals = 0;
    // The first asset goes; the process ends before the second.
    const spy = vi.spyOn(node.store, 'replaceGraphAndSubject').mockImplementation(async (...args) => {
      removals += 1;
      if (removals > 1) throw new Error('the process ends');
      return replace(...args);
    });
    // And before the end is written down.
    const { listedArrivals } = persistenceOf(node.agent);
    const put = listedArrivals.put.bind(listedArrivals);
    let puts = 0;
    const written = vi.spyOn(listedArrivals, 'put').mockImplementation(async (arrivals) => {
      puts += 1;
      if (puts > 1) throw new Error('the process ends');
      return put(arrivals);
    });
    await node.cleanUp();
    spy.mockRestore();
    written.mockRestore();
    expect((await node.has()).content).toEqual([2]);
    expect(node.states()).toEqual({ 1: 'leaving', 2: 'leaving' });

    // The author's next list finds the marks: what has gone stays away.
    await node.receive(await from.share(3, 'new'));
    expect((await node.has()).content).toEqual([2, 3]);

    await stop(node);
    // The first round after the start completes what has begun, whatever the limit is by now.
    const restarted = await startAgain(from.agent, node);
    await restarted.cleanUp(DAY);
    expect([await restarted.has(), restarted.states()]).toEqual([both(3), { 1: 'expired', 2: 'expired', 3: 'here' }]);
  }, 60_000);

  it('removes a copy that came back when a list was taken back', async () => {
    const { from, node } = await due();
    // The list without the asset removes it, and is refused after a round has found nothing there.
    const without = await from.without(1);
    await expect(node.receive(without, async () => {
      await node.cleanUp();
      throw new Error('not now');
    })).rejects.toThrow();
    expect([await node.has(), node.states()]).toEqual([both(1), { 1: 'expired', 2: 'expired' }]);
    await stop(node);
    const restarted = await startAgain(from.agent, node);
    // Not before the policy of the graph is known again.
    const policy = vi.spyOn((restarted.agent as unknown as PolicyHolder).rfc64PublicCatalogServiceV1, 'acceptedPolicySnapshot')
      .mockReturnValue(null);
    expect(await restarted.cleanUp(DAY)).toEqual([]);
    expect(await restarted.has()).toEqual(both(1));
    policy.mockRestore();
    expect(await restarted.cleanUp(DAY)).toEqual([REMOVED(1)]);
    expect(await restarted.has()).toEqual(both());
  }, 60_000);

  it('gives each copy that has failed its turn, also beside one that always fails', async () => {
    const { from, node } = await due();
    await node.receive(await from.share(3, 'third'));
    const query = node.store.query.bind(node.store);
    let failing = [1];
    vi.spyOn(node.store, 'query').mockImplementation(async (text, options) => {
      if (options?.source === 'rfc64-public-catalog-transition-snapshot' && failing.some(n => text.includes(`${graphOf(n)}>`))) throw new Error('store is busy');
      return query(text, options);
    });
    // A failure ends the turn of the list, so each round has one: first the oldest copy, then the next one.
    await node.cleanUp();
    failing = [1, 2];
    await node.cleanUp();
    expect((await node.has()).content).toEqual([1, 2, 3]);
    failing = [1];
    await node.cleanUp();
    await node.cleanUp();
    expect((await node.has()).content).toEqual([1]);
    failing = [];
    await node.cleanUp();
    expect(await node.has()).toEqual(both());
  }, 60_000);

  it('takes a limited number in one round and goes on in the next', async () => {
    const { node } = await due();
    const { listedArrivals } = persistenceOf(node.agent);
    const real = node.kept()!;
    expect(real.entries).toHaveLength(2);
    vi.spyOn(listedArrivals, 'put');
    const module = await import('../src/internal/listed-copy-expiry.js');
    await new Promise(resolve => setTimeout(resolve, 5));
    const input = (budget: number) => ({
      agent: node.agent, log: { info: () => {}, warn: () => {} }, ctx: {} as never,
      writeLocks: new Map<string, Promise<void>>(), now: Date.now(), ttlMs: 1, budget, gone: new Map(),
    });
    expect(await module.expireListedCopiesV1(input(1))).toBe(1);
    expect(Object.values(node.states()).sort()).toEqual(['expired', 'here']);
    expect(await module.expireListedCopiesV1(input(0))).toBe(0);
    expect(await module.expireListedCopiesV1(input(1_000))).toBe(1);
    expect(await node.has()).toEqual(both());
  }, 60_000);
});

describe('the file of arrivals', () => {
  it('counts as missing when it cannot be read, which removes nothing', async () => {
    const from = await author();
    const node = await member(from.agent);
    await node.receive(await from.share(1, 'old'));
    await node.cleanUp(DAY);
    const { rootPath } = persistenceOf(node.agent);
    const directory = join(rootPath, RFC64_LISTED_ARRIVAL_DIRECTORY_NAME_V1);
    const [file] = await readdir(directory);
    await stop(node);
    await writeFile(join(directory, file!), '{"version":1,"entries":[');
    await writeFile(join(directory, `.${file}.0011.tmp`), 'part');

    const before = Date.now();
    const restarted = await startAgain(from.agent, node);
    await restarted.cleanUp(DAY);
    expect(restarted.kept()!.entries).toEqual([expect.objectContaining({ state: 'here' })]);
    expect(restarted.kept()!.entries[0]!.arrivedAt).toBeGreaterThanOrEqual(before);
    expect([await restarted.has(), await readdir(directory)]).toEqual([both(1), [file]]);
  }, 60_000);
});
