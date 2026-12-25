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
 * it can't be mined any more. Against MockChainAdapter, with the offers' assets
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

function seller(offers = memoryAssets()): Seller {
  return new Seller({
    chain, dir, signer: SELLER.address, peerId: 'seller-peer', stopServingSeconds: 180, tickSeconds: 300, offers, log: (m) => logs.push(m),
    services: [{
      model: MODEL, serviceId: A, pricePerUnit: 10n, capacity: 4, provenance: 'upstream-claimed',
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

  it('logs an extension it cannot keep, and the job runs on', async () => {
    const s = seller();
    await s.load();
    await settle(s);
    // A directory where the file goes: the append fails.
    await mkdir(join(dir, OFFER_EXTENSIONS_FILE));
    await untilExtended(s);
    expect(logs).toContainEqual(expect.stringMatching(new RegExp(`what extending ${A}'s offer paid was not kept`)));
    // The offer still names the asset's new last epoch.
    expect(published).toHaveLength(2);
    expect(logs).toContainEqual(expect.stringMatching(/is stored through epoch/));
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
  let outcome: KnowledgeAssetExtensionOutcome;
  let assets: OfferAssets;

  /** The chain takes each extension, and its receipt does not come in time. `outcome` is what it says of one later. */
  beforeEach(() => {
    [sent, sentAgain, outcome, assets] = [[], [], null, memoryAssets()];
    Object.assign(chain, {
      extendKnowledgeAssetLifetime: async (kaId: bigint, _epochs: number, opts?: KnowledgeAssetExtensionOptions) => {
        const hash = ethers.id(`extension ${sent.length}`);
        const { endEpoch } = await chain.getKnowledgeAssetUpdateContext(kaId);
        const signed = { kaId: String(kaId), endEpoch: Number(endEpoch), tokenAmount: '12', signedTx: `signed ${hash}`, txHashes: [hash] };
        await opts?.onBroadcast?.(signed);
        sent.push(signed);
        await opts?.onBeforeReplacementBroadcast?.({ txHash: ethers.id(`faster ${hash}`), nonce: 0, replacesTxHashes: [hash] });
        throw new Error('no receipt in time');
      },
      getKnowledgeAssetExtensionOutcome: async () => outcome,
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
  async function restarted(): Promise<Seller> {
    const s = seller(assets);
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

  it('is logged when it cannot be sent again, and the run goes on', async () => {
    const s = await extended();
    Object.assign(chain, { rebroadcastReceiptBatch: async () => { throw new Error('underpriced'); } });
    await nextRun(s);
    expect(sent).toHaveLength(1);
    expect(logs).toContainEqual(expect.stringMatching(/extension of .* was not sent again: underpriced/));
  });
});
