// SPDX-License-Identifier: Apache-2.0
/**
 * What the seller paid to keep its offers stored (offer-extensions.ts): each
 * extension the offer job pays for is kept with the TRAC it paid, and the
 * earnings show this epoch's, each kept in the epoch it was paid in, which
 * the chain tells, though the job's run began in the one before; a record
 * that cannot be kept is logged and the
 * job runs on; an epoch's are read back by epoch, leaving out a line without
 * a whole TRAC amount. An extension whose answer was lost is sent once, across
 * a restart too, counted once it is mined, and replaced by a new one only when
 * it can't be mined any more; one that can't go out is the listing's problem,
 * and holds back neither a new price nor a withdrawal. Against MockChainAdapter, with the offers' assets
 * in memory in place of Verifiable Memory.
 */
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ethers } from 'ethers';
import {
  MockChainAdapter, marketplaceChainOf,
  type KnowledgeAssetExtensionOptions, type KnowledgeAssetExtensionOutcome, type MarketplaceChainAdapter, type SentKnowledgeAssetExtension,
} from '@origintrail-official/dkg-chain';
import {
  OFFER_EXTENSIONS_FILE,
  Seller,
  TERM_EPOCHS,
  earningsView,
  keepOfferExtension,
  offerExtensionsIn,
  serviceIdOf,
  type OfferAssets,
} from '../src/index.js';

const SELLER = new ethers.Wallet(`0x${'22'.repeat(32)}`);
const MODEL = 'urn:test:model:extensions';
const A = serviceIdOf(MODEL);

let dir: string;
let mock: MockChainAdapter;
let chain: MarketplaceChainAdapter;
let logs: string[];
let published: Array<{ name: string; kaId: bigint }>;

/** Offers' assets in memory: one asset per name, registered on the mock chain as stored for the term from its epoch. */
function memoryAssets(ids = new Map<string, bigint>()): OfferAssets {
  return {
    contextGraphId: 'test-marketplace',
    async publish(name) {
      let kaId = ids.get(name);
      if (kaId === undefined) {
        ids.set(name, kaId = BigInt(ids.size + 1));
        const { epoch } = await chain.getEpochTimes();
        mock.__registerKC({
          kaId, contextGraphId: 1n, merkleRootHex: ethers.ZeroHash, chunks: [], byteSize: 1_024n,
          startEpoch: BigInt(epoch), endEpoch: BigInt(epoch + TERM_EPOCHS), tokenAmount: 1n,
        });
      }
      published.push({ name, kaId });
      return { kaId };
    },
    async recover() {},
  };
}

function seller(offers = memoryAssets(), pricePerUnit = 10n): Seller {
  return new Seller({
    chain, dir, signer: SELLER.address, peerId: 'seller-peer', stopServingSeconds: 180, tickSeconds: 300, offers, log: (m) => logs.push(m),
    services: [{
      model: MODEL, serviceId: A, pricePerUnit, capacity: 4, provenance: 'upstream-claimed',
      connector: { kind: 'openai', complete: async () => ({ content: 'synthetic answer', promptTokens: 1, completionTokens: 1 }) },
    }],
  });
}

/** A tick, then a run of the offer job once the tick's own run is done. */
async function settle(s: Seller): Promise<void> {
  await s.tick();
  await s.offers!.run();
}

/** Move on to the epoch in which the offer's asset has two epochs left, and settle there. */
async function untilExtended(s: Seller): Promise<void> {
  for (let i = 0; i < TERM_EPOCHS - 2; i++) mock.__advanceEpoch();
  await settle(s);
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'marketplace-offer-extensions-'));
  mock = new MockChainAdapter('mock:31337', SELLER.address);
  mock.setMockACKSigner(SELLER);
  await mock.ensureProfile();
  chain = marketplaceChainOf(mock)!;
  logs = [];
  published = [];
  // The mock's clock is this host's, frozen here, so a second turning mid-test moves no time the tests compare.
  const frozen = (await chain.getEpochTimes()).now;
  const real = chain.getEpochTimes.bind(chain);
  vi.spyOn(chain, 'getEpochTimes').mockImplementation(async () => {
    const t = await real();
    return { ...t, now: Math.max(frozen, t.startsAt) };
  });
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

describe("the offers' extensions", () => {
  it('keeps each extension the offer job pays for, with the TRAC it paid, and the earnings show those of this epoch', async () => {
    const s = seller();
    await s.load();
    await settle(s);
    const extensions = vi.spyOn(chain, 'extendKnowledgeAssetLifetime');
    await untilExtended(s);
    expect(extensions).toHaveBeenCalledTimes(1);
    const paid = await extensions.mock.results[0]!.value as { hash: string; tokenAmount: bigint; endEpoch: number };
    expect(paid.tokenAmount).toBeGreaterThan(0n);
    const { epoch } = await chain.getEpochTimes();
    const kept = (await readFile(join(dir, OFFER_EXTENSIONS_FILE), 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
    expect(kept).toEqual([{ epoch, serviceId: A, kaId: String(published[0]!.kaId), tokenAmount: String(paid.tokenAmount), endEpoch: paid.endEpoch, txHash: paid.hash }]);
    expect(await s.offers!.extensionsIn(epoch)).toEqual({ extended: 1, trac: paid.tokenAmount });
    expect(await s.offers!.extensionsIn(epoch - 1)).toEqual({ extended: 0, trac: 0n });
    expect((await earningsView(s)).costs.offers).toEqual({ extended: 1, trac: String(paid.tokenAmount), tracTrac: ethers.formatEther(paid.tokenAmount) });
  });

  it('keeps an extension in the epoch it was paid in, though the run that paid for it began in the one before', async () => {
    const s = seller();
    await s.load();
    await settle(s);
    for (let i = 0; i < TERM_EPOCHS - 2; i++) mock.__advanceEpoch();
    const { epoch: began } = await chain.getEpochTimes();
    // The run reads its epoch, then the epoch turns before its extension is mined.
    const extend = chain.extendKnowledgeAssetLifetime.bind(chain);
    const extensions = vi.spyOn(chain, 'extendKnowledgeAssetLifetime').mockImplementation(async (...args) => {
      mock.__advanceEpoch();
      return extend(...args);
    });
    await settle(s);
    expect(extensions).toHaveBeenCalledTimes(1);
    const kept = (await readFile(join(dir, OFFER_EXTENSIONS_FILE), 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
    expect(kept).toMatchObject([{ epoch: began + 1, serviceId: A }]);
    expect(await s.offers!.extensionsIn(began + 1)).toMatchObject({ extended: 1 });
    expect(await s.offers!.extensionsIn(began)).toEqual({ extended: 0, trac: 0n });
  });

  it('pays once when the endpoints still show the old end epoch after the receipt, in the next runs and after a restart', async () => {
    const assets = memoryAssets();
    const s = seller(assets);
    await s.load();
    await settle(s);
    const extend = chain.extendKnowledgeAssetLifetime.bind(chain);
    const context = chain.getKnowledgeAssetUpdateContext.bind(chain);
    const { endEpoch: old } = await context(published[0]!.kaId);
    let behind: { mockRestore(): void } | undefined;
    const extensions = vi.spyOn(chain, 'extendKnowledgeAssetLifetime').mockImplementation(async (...args) => {
      const paid = await extend(...args);
      behind = vi.spyOn(chain, 'getKnowledgeAssetUpdateContext').mockImplementation(async (kaId) => ({ ...await context(kaId), endEpoch: old }));
      return { ...paid, endEpoch: Number(old) };
    });
    await untilExtended(s);
    await settle(s);
    const again = seller(assets);
    await again.load();
    await settle(again);
    expect(extensions).toHaveBeenCalledTimes(1);
    expect(again.offers!.publishedOf(A)!.offer.validUntilEpoch).toBe(Number(old) + TERM_EPOCHS);
    behind!.mockRestore();
    await settle(again);
    expect(extensions).toHaveBeenCalledTimes(1);
    expect(await again.offers!.extensionsIn((await chain.getEpochTimes()).epoch)).toMatchObject({ extended: 1 });
    expect(JSON.parse(await readFile(join(dir, 'seller-offers-by-graph.json'), 'utf8'))['test-marketplace'][A]).not.toHaveProperty('extending');
  });

  it('logs an extension it cannot keep, and the job runs on, and keeps it later', async () => {
    const assets = memoryAssets();
    const s = seller(assets);
    await s.load();
    await settle(s);
    // A directory where the file goes: the append fails.
    await mkdir(join(dir, OFFER_EXTENSIONS_FILE));
    await untilExtended(s);
    expect(logs).toContainEqual(expect.stringMatching(new RegExp(`what extending ${A}'s offer paid was not kept`)));
    // The offer still names the asset's new last epoch.
    expect(published).toHaveLength(2);
    expect(logs).toContainEqual(expect.stringMatching(/is stored through epoch/));
    // Once it can be kept, it is counted, in the epoch it was paid in, by a new process, too, and no other one is sent.
    const { epoch } = await chain.getEpochTimes();
    await rm(join(dir, OFFER_EXTENSIONS_FILE), { recursive: true });
    mock.__advanceEpoch();
    const extensions = vi.spyOn(chain, 'extendKnowledgeAssetLifetime');
    const again = seller(assets);
    await again.load();
    await settle(again);
    await settle(again);
    expect(extensions).not.toHaveBeenCalled();
    expect(await again.offers!.extensionsIn(epoch)).toMatchObject({ extended: 1 });
    expect(await again.offers!.extensionsIn(epoch + 1)).toMatchObject({ extended: 0 });
    expect(JSON.parse(await readFile(join(dir, 'seller-offers-by-graph.json'), 'utf8'))['test-marketplace'][A]).not.toHaveProperty('extending');
  });

  it("reads an epoch's back, leaving out a line without a whole TRAC amount", async () => {
    const extension = { serviceId: A, kaId: '1', endEpoch: 20, txHash: ethers.id('tx') };
    await keepOfferExtension(dir, { ...extension, epoch: 5, tokenAmount: '300' });
    await keepOfferExtension(dir, { ...extension, epoch: 5, tokenAmount: '400', txHash: ethers.id('tx 2') });
    await keepOfferExtension(dir, { ...extension, epoch: 6, tokenAmount: '500', txHash: ethers.id('tx 3') });
    // One transaction is paid once, however often it is kept.
    await keepOfferExtension(dir, { ...extension, epoch: 6, tokenAmount: '500', txHash: ethers.id('tx 3') });
    await writeFile(join(dir, OFFER_EXTENSIONS_FILE), `${JSON.stringify({ ...extension, epoch: 5, tokenAmount: '1e18' })}\nnull\n7\n`, { flag: 'a' });
    expect(await offerExtensionsIn(dir, 5)).toEqual({ extended: 2, trac: 700n });
    expect(await offerExtensionsIn(dir, 6)).toEqual({ extended: 1, trac: 500n });
    expect(await offerExtensionsIn(dir, 7)).toEqual({ extended: 0, trac: 0n });
    expect(await offerExtensionsIn(join(dir, 'nothing-kept'), 5)).toEqual({ extended: 0, trac: 0n });
  });
});

describe('an extension whose answer was lost', () => {
  let sent: SentKnowledgeAssetExtension[];
  let sentAgain: string[];
  /** The extension on disk as the chain gets it, and as it gets its speed-up. */
  let keptAtSend: unknown[];
  let outcome: KnowledgeAssetExtensionOutcome;
  let assets: OfferAssets;

  /** The chain takes each extension, and its receipt does not come in time. `outcome` is what it says of one later. */
  beforeEach(() => {
    [sent, sentAgain, keptAtSend, outcome, assets] = [[], [], [], null, memoryAssets()];
    Object.assign(chain, {
      extendKnowledgeAssetLifetime: async (kaId: bigint, _epochs: number, opts?: KnowledgeAssetExtensionOptions) => {
        const hash = ethers.id(`extension ${sent.length}`);
        const { endEpoch } = await chain.getKnowledgeAssetUpdateContext(kaId);
        const signed = { kaId: String(kaId), endEpoch: Number(endEpoch), tokenAmount: '12', signedTx: `signed ${hash}`, txHashes: [hash] };
        await opts?.onBroadcast?.(signed);
        keptAtSend.push((await recordOnDisk()).extending);
        sent.push(signed);
        await opts?.onBeforeReplacementBroadcast?.({ txHash: ethers.id(`faster ${hash}`), nonce: 0, replacesTxHashes: [hash] });
        keptAtSend.push((await recordOnDisk()).extending);
        throw new Error('no receipt in time');
      },
      // As on a real chain: by the hashes the seller kept, and by no other.
      getKnowledgeAssetExtensionOutcome: async ({ txHashes }: SentKnowledgeAssetExtension) => (
        outcome && 'mined' in outcome && !txHashes.includes(outcome.mined.hash) ? null : outcome),
      rebroadcastReceiptBatch: async (signedTx: string) => { sentAgain.push(signedTx); },
    });
  });

  /** A seller whose first extension was sent, without an answer. */
  async function extended(): Promise<Seller> {
    const s = seller(assets);
    await s.load();
    await settle(s);
    await untilExtended(s);
    expect(sent).toHaveLength(1);
    return s;
  }
  /** The next run, whatever the backoff. */
  async function nextRun(s: Seller): Promise<void> {
    s.offers!.poke(true);
    await s.offers!.run();
  }
  async function restarted(pricePerUnit?: bigint): Promise<Seller> {
    const s = seller(assets, pricePerUnit);
    await s.load();
    await settle(s);
    return s;
  }
  /** The first extension is mined, in the running epoch. */
  async function mine(): Promise<void> {
    await MockChainAdapter.prototype.extendKnowledgeAssetLifetime.call(mock, BigInt(sent[0]!.kaId), TERM_EPOCHS);
    outcome = { mined: { hash: sent[0]!.txHashes[0]!, epoch: (await chain.getEpochTimes()).epoch } };
  }
  const recordOnDisk = async () => JSON.parse(await readFile(join(dir, 'seller-offers-by-graph.json'), 'utf8'))['test-marketplace'][A];

  it('is not sent a second time while it can still be mined, and is counted once it is, in the epoch it was paid in', async () => {
    const s = await extended();
    await nextRun(s);
    expect(sent).toHaveLength(1);
    // Its own bytes again, in case it was dropped; and the offer stays listed.
    expect(new Set(sentAgain)).toEqual(new Set([sent[0]!.signedTx]));
    const { epoch } = await chain.getEpochTimes();
    expect(s.offers!.listingOf(A, epoch)).toMatchObject({ listed: true });
    expect(await s.offers!.extensionsIn(epoch)).toEqual({ extended: 0, trac: 0n });
    mock.__advanceEpoch();
    await mine();
    await nextRun(s);
    await nextRun(s);
    expect(sent).toHaveLength(1);
    expect(await s.offers!.extensionsIn(epoch)).toEqual({ extended: 0, trac: 0n });
    expect(await s.offers!.extensionsIn(epoch + 1)).toEqual({ extended: 1, trac: 12n });
    expect(s.offers!.publishedOf(A)!.offer.validUntilEpoch).toBe(sent[0]!.endEpoch + TERM_EPOCHS);
    expect(await recordOnDisk()).not.toHaveProperty('extending');
  });

  it('is not sent a second time by a new process either, which counts it once it is mined', async () => {
    await extended();
    const { signedTx, txHashes: [hash] } = sent[0]!;
    expect(keptAtSend).toMatchObject([{ signedTx, txHashes: [hash] }, { signedTx, txHashes: [hash, ethers.id(`faster ${hash}`)] }]);
    const kept = await recordOnDisk();
    const s = await restarted();
    expect(sent).toHaveLength(1);
    // What the record holds beside it is what an older release reads.
    expect(kept).toMatchObject({
      kaId: sent[0]!.kaId, offer: { serviceId: A }, extending: { signedTx: sent[0]!.signedTx, txHashes: [sent[0]!.txHashes[0], ethers.id(`faster ${sent[0]!.txHashes[0]}`)] },
    });
    await mine();
    await nextRun(s);
    expect(sent).toHaveLength(1);
    expect(await s.offers!.extensionsIn((await chain.getEpochTimes()).epoch)).toEqual({ extended: 1, trac: 12n });
  });

  it('is followed by a new one once it cannot be mined any more, and only what was mined is counted', async () => {
    const s = await extended();
    outcome = { never: true };
    s.offers!.poke(true);
    await s.offers!.stop();
    expect(sent).toHaveLength(2);
    expect((await recordOnDisk()).extending.signedTx).toBe(sent[1]!.signedTx);
    expect(await s.offers!.extensionsIn((await chain.getEpochTimes()).epoch)).toEqual({ extended: 0, trac: 0n });
  });

  it('is counted in the epoch it was sent in when the chain cannot tell, and once, though the job stopped before it was settled', async () => {
    await extended();
    const file = join(dir, 'seller-offers-by-graph.json');
    const before = await readFile(file, 'utf8');
    const { epoch } = await chain.getEpochTimes();
    mock.__advanceEpoch();
    // Mined, while the endpoint that gives the asset's end epoch is still behind: no second one goes for that.
    outcome = { mined: { hash: sent[0]!.txHashes[0]! } };
    await restarted();
    expect(await recordOnDisk()).toHaveProperty('extending');
    await mine();
    outcome = { mined: { hash: sent[0]!.txHashes[0]! } };
    await restarted();
    expect(await recordOnDisk()).not.toHaveProperty('extending');
    await writeFile(file, before);
    const s = await restarted();
    expect(sent).toHaveLength(1);
    expect(s.offers!.publishedOf(A)!.offer.validUntilEpoch).toBe(sent[0]!.endEpoch + TERM_EPOCHS);
    expect(await s.offers!.extensionsIn(epoch)).toEqual({ extended: 1, trac: 12n });
    expect(await s.offers!.extensionsIn(epoch + 1)).toEqual({ extended: 0, trac: 0n });
  });

  it('is settled for a service that is withdrawn since, and not sent again for it', async () => {
    const s = await extended();
    await s.offers!.states.set(A, { withdrawn: true });
    await nextRun(s);
    expect(sentAgain).toEqual([]);
    await mine();
    await nextRun(s);
    expect(sent).toHaveLength(1);
    expect(await s.offers!.extensionsIn((await chain.getEpochTimes()).epoch)).toEqual({ extended: 1, trac: 12n });
  });

  /** What the listing says of the running epoch. */
  const listing = async (s: Seller) => s.offers!.listingOf(A, (await chain.getEpochTimes()).epoch);
  /** The chain, or an endpoint of it that is behind, shows the end epoch from before the first extension. */
  const showsOldEnd = () => {
    const context = chain.getKnowledgeAssetUpdateContext.bind(chain);
    return vi.spyOn(chain, 'getKnowledgeAssetUpdateContext').mockImplementation(async (kaId) => ({ ...await context(kaId), endEpoch: BigInt(sent[0]!.endEpoch) }));
  };
  /** Somebody else extends the asset, for the same term. */
  const extendedByAnother = () => MockChainAdapter.prototype.extendKnowledgeAssetLifetime.call(mock, BigInt(sent[0]!.kaId), TERM_EPOCHS);

  it("is the listing's problem when it cannot be sent again, once the rest of the run is done", async () => {
    await extended();
    Object.assign(chain, { rebroadcastReceiptBatch: async () => { throw Object.assign(new Error('insufficient funds for gas'), { code: 'INSUFFICIENT_FUNDS' }); } });
    const before = published.length;
    const s = await restarted(11n);
    expect(published).toHaveLength(before + 1);
    expect(s.offers!.publishedOf(A)!.offer.pricePerUnit).toBe(11n);
    expect(await listing(s)).toMatchObject({ listed: true, problem: 'no-gas', message: 'insufficient funds for gas', retryAt: expect.any(Number) });
    Object.assign(chain, { rebroadcastReceiptBatch: async () => { throw 'refused'; } });
    await nextRun(s);
    expect(await listing(s)).toMatchObject({ problem: 'error', message: 'refused' });
    // It goes out again: no problem any more.
    Object.assign(chain, { rebroadcastReceiptBatch: async () => undefined });
    await nextRun(s);
    expect(await listing(s)).not.toHaveProperty('problem');
    expect(sent).toHaveLength(1);
  });

  it('holds back no new price set while it waits for its next try', async () => {
    const s = await extended();
    Object.assign(chain, { rebroadcastReceiptBatch: async () => { throw new Error('insufficient funds for gas'); } });
    await nextRun(s);
    const { retryAt } = await listing(s);
    expect(retryAt).toBeGreaterThan((await chain.getEpochTimes()).now);
    await s.setNextPrice(A, 11n);
    await s.offers!.run();
    expect(s.offers!.publishedOf(A)!.offer.nextPricePerUnit).toBe(11n);
  });

  it("is the listing's problem, too, when it is not mined by the next epoch", async () => {
    const s = await extended();
    await nextRun(s);
    expect(await listing(s)).not.toHaveProperty('problem');
    const { epoch } = await chain.getEpochTimes();
    mock.__advanceEpoch();
    await nextRun(s);
    expect(await listing(s)).toMatchObject({ listed: true, problem: 'error', message: expect.stringContaining(`sent in epoch ${epoch}, is not mined yet`) });
    await mine();
    await nextRun(s);
    expect(await listing(s)).toMatchObject({ listed: true, validUntilEpoch: sent[0]!.endEpoch + TERM_EPOCHS });
    expect(await listing(s)).not.toHaveProperty('problem');
  });

  it('holds back neither a new price nor a withdrawal while the chain cannot be asked what became of it', async () => {
    await extended();
    Object.assign(chain, { getKnowledgeAssetExtensionOutcome: async () => { throw new Error('no endpoint answers'); } });
    const before = published.length;
    const s = await restarted(11n);
    expect(published).toHaveLength(before + 1);
    expect(s.offers!.publishedOf(A)!.offer.pricePerUnit).toBe(11n);
    await s.offers!.states.set(A, { withdrawn: true });
    await nextRun(s);
    expect(s.offers!.publishedOf(A)!.offer.withdrawn).toBe(true);
    expect(logs).toContainEqual(expect.stringMatching(/what became of the extension of .* cannot be read: no endpoint answers/));
    expect(sent).toHaveLength(1);
    expect(await recordOnDisk()).toHaveProperty('extending');
  });

  it('is not sent again once somebody else extended the asset, until that term runs out, too, and then it is that extension', async () => {
    const s = await extended();
    await extendedByAnother();
    sentAgain = [];
    await nextRun(s);
    expect(sentAgain).toEqual([]);
    expect(await listing(s)).toMatchObject({ listed: true, validUntilEpoch: sent[0]!.endEpoch + TERM_EPOCHS });
    for (let i = 0; i < TERM_EPOCHS; i++) mock.__advanceEpoch();
    await nextRun(s);
    // The one signed back then, whose nonce is still free: never a second one beside it.
    expect(new Set(sentAgain)).toEqual(new Set([sent[0]!.signedTx]));
    expect(await listing(s)).not.toHaveProperty('problem');
    const { epoch } = await chain.getEpochTimes();
    expect((await recordOnDisk()).extending).toMatchObject({ endEpoch: sent[0]!.endEpoch, again: { endEpoch: sent[0]!.endEpoch + TERM_EPOCHS, epoch } });
    // Mined: twelve epochs more than the other one's, though an endpoint is behind.
    outcome = { mined: { hash: sent[0]!.txHashes[0]! } };
    await nextRun(s);
    expect(s.offers!.publishedOf(A)!.offer.validUntilEpoch).toBe(sent[0]!.endEpoch + 2 * TERM_EPOCHS);
    await mine();
    await nextRun(s);
    expect(await recordOnDisk()).not.toHaveProperty('extending');
    expect(await s.offers!.extensionsIn(epoch)).toEqual({ extended: 1, trac: 12n });
    expect(sent).toHaveLength(1);
  });

  it('is not followed by another one when an endpoint is behind again after it was settled, nor after a restart', async () => {
    const s = await extended();
    await mine();
    await nextRun(s);
    expect(await recordOnDisk()).not.toHaveProperty('extending');
    const count = published.length;
    const behind = showsOldEnd();
    await nextRun(s);
    const again = await restarted();
    expect(sent).toHaveLength(1);
    expect(published).toHaveLength(count);
    expect(await listing(again)).toMatchObject({ listed: true, validUntilEpoch: sent[0]!.endEpoch + TERM_EPOCHS });
    // The next one goes out in its time.
    behind.mockRestore();
    for (let i = 0; i < TERM_EPOCHS; i++) mock.__advanceEpoch();
    await nextRun(again);
    expect(sent).toHaveLength(2);
  });

  it('is followed by another one before the offer ends when the chain goes on showing the old end epoch', async () => {
    const s = await extended();
    await mine();
    await nextRun(s);
    expect(await listing(s)).toMatchObject({ listed: true, validUntilEpoch: sent[0]!.endEpoch + TERM_EPOCHS });
    // Its block was replaced by one without it.
    showsOldEnd();
    mock.__advanceEpoch();
    await nextRun(s);
    expect(sent).toHaveLength(1);
    mock.__advanceEpoch();
    expect((await chain.getEpochTimes()).epoch).toBe(sent[0]!.endEpoch);
    const again = await restarted();
    expect(sent).toHaveLength(2);
    expect(await listing(again)).toHaveProperty('problem');
  });

  it('is not added a second time to an end epoch that has it already, when the node was off until the next one is due', async () => {
    await extended();
    const { epoch } = await chain.getEpochTimes();
    await mine();
    for (let i = 0; i < TERM_EPOCHS; i++) mock.__advanceEpoch();
    const answer = chain.getKnowledgeAssetExtensionOutcome;
    Object.assign(chain, { getKnowledgeAssetExtensionOutcome: async () => { throw new Error('no endpoint answers'); } });
    const s = await restarted();
    expect(sent).toHaveLength(1);
    Object.assign(chain, { getKnowledgeAssetExtensionOutcome: answer });
    await nextRun(s);
    expect(await listing(s)).toMatchObject({ validUntilEpoch: sent[0]!.endEpoch + TERM_EPOCHS });
    expect(await s.offers!.extensionsIn(epoch)).toEqual({ extended: 1, trac: 12n });
    // So the next one goes out, once, for the epochs after it.
    expect(sent).toHaveLength(2);
    expect(sent[1]!.endEpoch).toBe(sent[0]!.endEpoch + TERM_EPOCHS);
    await extendedByAnother();
    outcome = { mined: { hash: sent[1]!.txHashes[0]!, epoch: epoch + TERM_EPOCHS } };
    await nextRun(s);
    expect(await listing(s)).toMatchObject({ validUntilEpoch: sent[0]!.endEpoch + 2 * TERM_EPOCHS });
    expect(sent).toHaveLength(2);
  });

  it('is not followed by another one when it was taken for a later term that an endpoint behind it showed', async () => {
    await extended();
    const { epoch } = await chain.getEpochTimes();
    // Somebody else adds an epoch, and then it is mined, just before the epoch turns.
    await MockChainAdapter.prototype.extendKnowledgeAssetLifetime.call(mock, BigInt(sent[0]!.kaId), 1);
    await mine();
    mock.__advanceEpoch();
    const context = chain.getKnowledgeAssetUpdateContext.bind(chain);
    const behind = vi.spyOn(chain, 'getKnowledgeAssetUpdateContext').mockImplementation(async (kaId) => ({ ...await context(kaId), endEpoch: BigInt(sent[0]!.endEpoch + 1) }));
    const answer = chain.getKnowledgeAssetExtensionOutcome;
    Object.assign(chain, { getKnowledgeAssetExtensionOutcome: async () => { throw new Error('no endpoint answers'); } });
    const s = await restarted();
    expect((await recordOnDisk()).extending).toMatchObject({ endEpoch: sent[0]!.endEpoch, again: { endEpoch: sent[0]!.endEpoch + 1, epoch: epoch + 1 } });
    Object.assign(chain, { getKnowledgeAssetExtensionOutcome: answer });
    await nextRun(s);
    expect(sent).toHaveLength(1);
    expect(await listing(s)).toMatchObject({ listed: true, validUntilEpoch: sent[0]!.endEpoch + TERM_EPOCHS });
    // The endpoint has caught up.
    behind.mockRestore();
    await nextRun(s);
    expect(sent).toHaveLength(1);
    expect(await listing(s)).toMatchObject({ listed: true, validUntilEpoch: sent[0]!.endEpoch + 1 + TERM_EPOCHS });
    expect(await recordOnDisk()).not.toHaveProperty('extending');
    expect(await s.offers!.extensionsIn(epoch)).toEqual({ extended: 1, trac: 12n });
  });

  it('is counted, once, when no receipt is left either after the node was off until the next one is due', async () => {
    await extended();
    const { epoch } = await chain.getEpochTimes();
    await mine();
    const { endEpoch } = await chain.getKnowledgeAssetUpdateContext(BigInt(sent[0]!.kaId));
    for (let i = 0; i < TERM_EPOCHS; i++) mock.__advanceEpoch();
    Object.assign(chain, { getKnowledgeAssetExtensionOutcome: async () => { throw new Error('no endpoint answers'); } });
    const s = await restarted();
    expect(sent).toHaveLength(1);
    // As a real chain answers without a receipt: by its nonce, used, and whether the asset lasts longer than it did when signed.
    Object.assign(chain, {
      getKnowledgeAssetExtensionOutcome: async (asked: SentKnowledgeAssetExtension) => {
        if (asked.signedTx !== sent[0]!.signedTx) return null;
        return Number(endEpoch) > asked.endEpoch ? { mined: { hash: asked.txHashes.at(-1)!, endEpoch: Number(endEpoch) } } : { never: true };
      },
    });
    await nextRun(s);
    expect(await s.offers!.extensionsIn(epoch)).toEqual({ extended: 1, trac: 12n });
    expect(await s.offers!.extensionsIn(epoch + TERM_EPOCHS)).toEqual({ extended: 0, trac: 0n });
    expect(await listing(s)).toMatchObject({ validUntilEpoch: sent[0]!.endEpoch + TERM_EPOCHS });
    expect(sent).toHaveLength(2);
  });

  it('is not counted when no receipt is left and the asset moved by less than it adds: somebody else extended it', async () => {
    const s = await extended();
    const { epoch } = await chain.getEpochTimes();
    mock.__advanceEpoch();
    mock.__advanceEpoch();
    await MockChainAdapter.prototype.extendKnowledgeAssetLifetime.call(mock, BigInt(sent[0]!.kaId), 5);
    outcome = { mined: { hash: sent[0]!.txHashes[0]!, endEpoch: sent[0]!.endEpoch + 5 } };
    await nextRun(s);
    for (const e of [epoch, epoch + 2]) expect(await s.offers!.extensionsIn(e)).toEqual({ extended: 0, trac: 0n });
    expect(await listing(s)).toMatchObject({ listed: true, validUntilEpoch: sent[0]!.endEpoch + 5 });
    expect(await recordOnDisk()).not.toHaveProperty('extending');
    // An endpoint that is behind has none sent for it, either.
    showsOldEnd();
    await nextRun(s);
    expect(sent).toHaveLength(1);
  });

  it('is counted by the hash of a speed-up alone, after a restart', async () => {
    await extended();
    await mine();
    outcome = { mined: { hash: ethers.id(`faster ${sent[0]!.txHashes[0]}`) } };
    const s = await restarted();
    expect(await s.offers!.extensionsIn((await chain.getEpochTimes()).epoch)).toEqual({ extended: 1, trac: 12n });
    expect(sent).toHaveLength(1);
  });

  it('is counted once when the chain names one of its hashes first and another later', async () => {
    const s = await extended();
    outcome = { mined: { hash: ethers.id(`faster ${sent[0]!.txHashes[0]}`) } };
    await nextRun(s);
    await mine();
    await nextRun(s);
    expect(await s.offers!.extensionsIn((await chain.getEpochTimes()).epoch)).toEqual({ extended: 1, trac: 12n });
  });

  it('holds back the next one, and says so, when its record is damaged, until the asset is stored for longer', async () => {
    await extended();
    const file = join(dir, 'seller-offers-by-graph.json');
    const kept = JSON.parse(await readFile(file, 'utf8'));
    const { extending } = kept['test-marketplace'][A];
    for (const damaged of [{ signedTx: 5 }, 7, { ...extending, txHashes: [] }, { ...extending, tokenAmount: '1e18' }, { ...extending, endEpoch: '13' }]) {
      kept['test-marketplace'][A].extending = damaged;
      await writeFile(file, JSON.stringify(kept));
      logs = [];
      const s = await restarted();
      expect(logs).toContainEqual(expect.stringMatching(new RegExp(`the extension sent for ${A}'s offer cannot be read`)));
      const price = BigInt(20 + published.length);
      await s.setNextPrice(A, price);
      await s.offers!.run();
      expect(s.offers!.publishedOf(A)!.offer.nextPricePerUnit).toBe(price);
      expect(sent).toHaveLength(1);
      expect(await listing(s)).toMatchObject({ listed: true, problem: 'error', message: expect.stringMatching(/cannot be read, so no other one is sent before .*seller-offers-by-graph\.json in the node's folder/) });
      expect((await recordOnDisk()).extending).toEqual(damaged);
    }
    // It was mined after all: the asset is stored for longer, and the next extension goes out in its time.
    await mine();
    const s = await restarted();
    expect(await recordOnDisk()).not.toHaveProperty('extending');
    expect(await listing(s)).not.toHaveProperty('problem');
    for (let i = 0; i < TERM_EPOCHS; i++) mock.__advanceEpoch();
    await nextRun(s);
    expect(sent).toHaveLength(2);
  });

  it("is followed by another one, and the log says so, in the asset's last epoch, when its record is damaged", async () => {
    await extended();
    const file = join(dir, 'seller-offers-by-graph.json');
    const kept = JSON.parse(await readFile(file, 'utf8'));
    kept['test-marketplace'][A].extending = { signedTx: 5 };
    await writeFile(file, JSON.stringify(kept));
    mock.__advanceEpoch();
    const s = await restarted();
    expect(sent).toHaveLength(1);
    expect(logs.join('\n')).not.toContain('another one is sent');
    mock.__advanceEpoch();
    await nextRun(s);
    expect(sent).toHaveLength(2);
    expect(logs).toContainEqual(expect.stringMatching(/cannot be read, and epoch \d+ is the asset's last: another one is sent, and if the first is mined, too, both are paid/));
  });
});
