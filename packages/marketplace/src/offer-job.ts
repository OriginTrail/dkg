// SPDX-License-Identifier: Apache-2.0

/**
 * The seller's offers in Verifiable Memory (OT-RFC-27): one Knowledge Asset
 * per service, `offer-<serviceId>`, in the Marketplace Context Graph, kept as
 * the seller's terms are, by the offer job.
 *
 * Each run, for each service, while the node is a Core Node:
 *   1. A publish that was confirmed while the catalog's record of it was not
 *      kept ("catalog pending") is finished from its recovery evidence; it is
 *      never published again.
 *   2. The asset's end epoch is read from the chain, and with two epochs or
 *      fewer left the asset is extended by `TERM_EPOCHS`, from the wallet
 *      that pays for the node's publishes. The extension is kept before it is
 *      sent, until what it paid is in the earnings: while one whose answer was
 *      lost can still be mined, no second one is sent: with two epochs or
 *      fewer left, the same signed one goes again, which is paid once at
 *      most. When it can't go out, is not mined by the next epoch, or its
 *      record can't be read, the run goes on, and Operate says why. What an
 *      extension reached is kept, too, and counts in the epoch it was paid
 *      in and the next: an endpoint that is behind has no second one sent.
 *      After that the chain alone counts, so no offer ends unnoticed.
 *   3. The offer the seller would sign now: its settings, this epoch's price
 *      and the next's, and the asset's end epoch (for a new asset,
 *      `TERM_EPOCHS` from now). The schedule published is kept while it
 *      prices this epoch and the next as the seller does.
 *   4. Unchanged from the offer last published, and signed by the node's
 *      signing wallet, nothing is sent. Changed (a price, a setting, the peer
 *      id, the end epoch after an extension, the wallet that signs), it is
 *      signed, later than the one before it, and published: the first time, or
 *      as an update of the same asset.
 * A service the settings no longer name is withdrawn: its offer is published
 * once more, marked withdrawn, and no longer extended. What was published is
 * kept on disk by graph (`seller-offers-by-graph.json`), so a restart sends
 * nothing, and a graph the seller has not published to gets offers of its
 * own; the assets in a graph it published to before are kept as they are,
 * and extended no more while another graph is the seller's.
 *
 * A run that fails for a service (no TRAC or gas, too few ACKs, a graph that is not
 * registered or has not admitted the node) leaves it as it was, says why in
 * Operate, and is tried again after a backoff: one tick, doubling up to an
 * hour. A seller without a published offer is not listed. Runs take turns,
 * and the seller starts them beside its landing tick, never inside it.
 */
import { basename, join } from 'node:path';
import { readFile } from 'node:fs/promises';
import {
  SERVICE_CLASS_INFERENCE,
  enrichEvmError,
  type MarketplaceChainAdapter,
  type MarketplaceDomain,
  type SentKnowledgeAssetExtension,
} from '@origintrail-official/dkg-chain';
import { KeyedLock, writeDurably } from './journal.js';
import { OfferingStates } from './seller-state.js';
import {
  MARKETPLACE_NS,
  scheduledPrice,
  serviceOfferFromWire,
  serviceOfferQuads,
  serviceOfferSignerOf,
  serviceOfferToWire,
  serviceOffersFromBindings,
  signServiceOffer,
  type OfferQuad,
  type ServiceOffer,
  type ServiceOfferWire,
} from './offers.js';
import { keepOfferExtension, offerExtensionsIn, type OfferExtension } from './offer-extensions.js';

/** The epochs a new offer asset is stored for, and an extension adds. */
export const TERM_EPOCHS = 12;
/** An asset is extended once this many epochs or fewer are left of it. */
export const EXTEND_WITHIN_EPOCHS = 2;
/** The longest wait before a failed run is tried again, in seconds. */
export const MAX_OFFER_BACKOFF_SECONDS = 3_600;

/** Where the offers go: the Marketplace Context Graph's Verifiable Memory, through the node's agent. */
export interface OfferAssets {
  /** The graph's id, as the node's settings name it: what was published is kept by it. */
  contextGraphId: string;
  /** Publish `quads` as the asset `name`: the first time, or as an update of the one published under it. */
  publish(name: string, quads: OfferQuad[]): Promise<{ kaId: bigint }>;
  /** Finish the catalog's record of a confirmed publish, from the evidence its error carried. */
  recover(evidence: unknown): Promise<void>;
}

/** What a service offers, from the seller's settings. */
export interface OfferedService {
  serviceId: string;
  model: string;
  provenance: 'weights-pinned' | 'upstream-claimed';
  tokenizerBundle?: string;
  capacity: number | null;
}

/** The fields every offer has, whatever its kind: the job keeps them as the seller's terms change. */
export interface SignedOffer {
  seller: bigint;
  serviceId: string;
  serviceClass: number;
  unit: string;
  capacity: number | null;
  peerId: string;
  pricePerUnit: bigint;
  priceEpoch: number;
  nextPricePerUnit?: bigint;
  validUntilEpoch: number;
  withdrawn: boolean;
  signedAt: number;
  signature: string;
}

/** An offer before it is signed. */
export type UnsignedOffer<O extends SignedOffer> = Omit<O, 'signedAt' | 'signature'>;

/**
 * One kind of offer, as the job keeps it: its records file, what it adds to the fields every offer has, how it is
 * signed and written, and how a record of it reads back. Models' offers are `MODEL_OFFERS`.
 */
export interface OfferKind<S extends { serviceId: string }, O extends SignedOffer> {
  /** The file, beside the seller's other files, that keeps what was published, by graph. */
  file: string;
  /** What the kind adds to an offer: from a service the settings name, or from the offer last published for one they no longer do. */
  terms(from: S | O): Omit<UnsignedOffer<O>, 'seller' | 'serviceId' | 'peerId' | 'pricePerUnit' | 'priceEpoch' | 'nextPricePerUnit' | 'validUntilEpoch' | 'withdrawn'>;
  /** Whether two offers' terms are alike, `signedAt` and the signature aside. */
  sameTerms(a: UnsignedOffer<O>, b: UnsignedOffer<O>): boolean;
  sign(chain: Pick<MarketplaceChainAdapter, 'signTypedDataAs'>, signer: string, domain: MarketplaceDomain, offer: Omit<O, 'signature'>): Promise<O>;
  /** The wallet that signed it, or `null`. */
  signerOf(domain: MarketplaceDomain, offer: O): string | null;
  quads(offer: O): OfferQuad[];
  toWire(offer: O): unknown;
  /** A record's offer as kept, already read back once. */
  fromWire(wire: unknown): O;
  /** The offer a record keeps, when it reads back as a buyer reads its asset; `undefined` otherwise. */
  readBack(wire: unknown): O | undefined;
}

export type ListingProblem =
  | 'not-core-node' | 'not-admitted' | 'no-trac' | 'no-gas' | 'no-ack-quorum' | 'graph-not-registered' | 'catalog-pending' | 'expired' | 'error';

/** A service's offer as Operate shows it (`Offering.listing`). */
export interface Listing {
  /** In Verifiable Memory, valid this epoch, not withdrawn, its catalog record kept, and the node a Core Node. */
  listed: boolean;
  kaId?: string;
  validUntilEpoch?: number;
  withdrawn?: boolean;
  /** Why it is not listed, or why its last run failed. */
  problem?: ListingProblem;
  message?: string;
  /** Chain seconds: when a failed run is tried again. */
  retryAt?: number;
}

/**
 * Why a publish, an extension or a recovery failed, by the error's code, name or revert. `no-gas`: a wallet that may
 * pay lacks only the gas, or an endpoint refused the paying wallet for its gas.
 */
export function listingProblemOf(err: unknown): ListingProblem {
  const { code, name, onlyGasMissing } = (err ?? {}) as { code?: unknown; name?: unknown; onlyGasMissing?: unknown };
  if (code === 'MARKETPLACE_NOT_ADMITTED') return 'not-admitted';
  if (code === 'CONFIRMED_CATALOG_OBLIGATION_PENDING') return 'catalog-pending';
  if (code === 'CG_NOT_REGISTERED') return 'graph-not-registered';
  if (code === 'NO_FUNDED_PUBLISHER_WALLET' || name === 'InsufficientPublisherFundsError') return onlyGasMissing === true ? 'no-gas' : 'no-trac';
  if (code === 'INSUFFICIENT_FUNDS') return 'no-gas';
  if (name === 'QuorumUnmetError') return 'no-ack-quorum';
  const revert = enrichEvmError(err);
  if (revert === 'TooLowBalance' || revert === 'ERC20InsufficientBalance') return 'no-trac';
  if (code === 'OFFER_EXPIRED' || revert === 'KnowledgeAssetExpired') return 'expired';
  return 'error';
}

/** A confirmed publish whose catalog record is owed: the asset's id and the evidence to finish it from. */
function catalogPendingOf(err: unknown): { kaId: string; evidence: unknown } | undefined {
  if (listingProblemOf(err) !== 'catalog-pending') return undefined;
  const { transaction, recoveryEvidence } = err as { transaction?: { kaId?: bigint; batchId?: bigint }; recoveryEvidence?: unknown };
  const kaId = transaction?.kaId ?? transaction?.batchId;
  return kaId === undefined || recoveryEvidence === undefined ? undefined : { kaId: kaId.toString(), evidence: recoveryEvidence };
}

/** What is kept of one service's asset: its id, the offer last published, as its kind writes it, and the catalog record a confirmed publish owes. */
interface AssetRecord {
  kaId: string;
  offer: unknown;
  pending?: unknown;
  /**
   * An extension of the asset that was signed, and the epoch it was (`SentExtension`): here until what it paid is kept,
   * or it can't be mined. One that cannot be read is kept as it is, and holds back the next. Older releases leave it out.
   */
  extending?: unknown;
  reached?: Reached;
}

/** The end epoch the asset's last extension gave it, and the epoch that was in (`stillCounts`). */
interface Reached {
  endEpoch: number;
  epoch: number;
}

/** Whether an endpoint that shows less than `reached` may only be behind: from the second epoch after it, the chain alone counts. */
const stillCounts = (reached: Reached, epoch: number) => epoch <= reached.epoch + 1;

const isReached = (v: unknown): v is Reached => isObject(v) && Number.isSafeInteger(v.endEpoch) && Number.isSafeInteger(v.epoch);

/** An extension as it was signed, in `epoch`; `again`: the later term `sendAgain` took it for, by its end epoch, and the epoch it did. */
type SentExtension = SentKnowledgeAssetExtension & { epoch: number; again?: Reached };

/** Whether a kept extension has all it takes to learn what became of it. */
function isSentExtension(v: unknown): v is SentExtension {
  const { kaId, endEpoch, epoch, tokenAmount, signedTx, txHashes, again } = isObject(v) ? v : ({} as Record<string, unknown>);
  return [kaId, tokenAmount].every((n) => typeof n === 'string' && /^\d+$/.test(n)) && Number.isSafeInteger(endEpoch) && Number.isSafeInteger(epoch)
    && typeof signedTx === 'string' && signedTx !== '' && Array.isArray(txHashes) && txHashes.length > 0 && txHashes.every((h) => typeof h === 'string')
    && (again === undefined || isReached(again));
}

const MODEL_TERMS = ['seller', 'serviceId', 'serviceClass', 'unit', 'model', 'provenance', 'tokenizerBundle', 'capacity', 'peerId',
  'pricePerUnit', 'priceEpoch', 'nextPricePerUnit', 'validUntilEpoch', 'withdrawn'] as const;

/** The terms of two model offers alike, `signedAt` and the signature aside. */
function sameModelTerms(a: UnsignedOffer<ServiceOffer>, b: UnsignedOffer<ServiceOffer>): boolean {
  return MODEL_TERMS.every((k) => a[k] === b[k]);
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** The offer a record keeps, when it reads back as a buyer reads its asset (offers.ts checks each field); `undefined` otherwise. */
function publishedOffer(wire: unknown): ServiceOffer | undefined {
  if (!isObject(wire)) return undefined;
  try {
    const offer = serviceOfferFromWire(wire as ServiceOfferWire);
    const row: Record<string, string> = {};
    for (const q of serviceOfferQuads(offer)) if (q.predicate.startsWith(MARKETPLACE_NS)) row[q.predicate.slice(MARKETPLACE_NS.length)] = q.object;
    const [read] = serviceOffersFromBindings([row]);
    return read && sameModelTerms(read, offer) && read.signedAt === offer.signedAt && read.signature === offer.signature ? read : undefined;
  } catch {
    return undefined;
  }
}

/** Models' offers: `ServiceOffer`, one per model the settings name, kept in `seller-offers-by-graph.json`. */
export const MODEL_OFFERS: OfferKind<OfferedService, ServiceOffer> = {
  file: 'seller-offers-by-graph.json',
  terms: (from) => ({
    serviceClass: SERVICE_CLASS_INFERENCE, unit: 'token', model: from.model, provenance: from.provenance,
    ...(from.tokenizerBundle ? { tokenizerBundle: from.tokenizerBundle } : {}), capacity: from.capacity,
  }),
  sameTerms: sameModelTerms,
  sign: signServiceOffer,
  signerOf: serviceOfferSignerOf,
  quads: serviceOfferQuads,
  toWire: serviceOfferToWire,
  fromWire: (wire) => serviceOfferFromWire(wire as ServiceOfferWire),
  readBack: publishedOffer,
};

/** The extension a record keeps; `undefined` for none, and for one that cannot be read. */
const sentOf = (record?: AssetRecord) => (isSentExtension(record?.extending) ? record.extending : undefined);

/**
 * One graph's records as the file keeps them, each checked: an asset id, and an offer that reads back as published.
 * Throws on any other. A damaged `extending` is kept as it is, and logged.
 */
function recordsOf<O extends SignedOffer>(kind: OfferKind<{ serviceId: string }, O>, value: unknown, where: string, log?: (message: string) => void): Record<string, AssetRecord> {
  if (value === undefined) return {};
  if (!isObject(value)) throw new Error(`${where} holds no offers by service`);
  const records: Record<string, AssetRecord> = {};
  for (const [serviceId, record] of Object.entries(value)) {
    const { kaId, offer, pending, extending, reached } = isObject(record) ? record : ({} as Record<string, unknown>);
    const read = kind.readBack(offer);
    if (typeof kaId !== 'string' || !/^[1-9]\d*$/.test(kaId) || !read || read.serviceId !== serviceId) {
      throw new Error(`${where} holds no published offer for ${serviceId}`);
    }
    if (extending !== undefined && extending !== null && !isSentExtension(extending)) {
      log?.(`[marketplace] ${where} the extension sent for ${serviceId}'s offer cannot be read: no other one is sent before the asset's last epoch`);
    }
    records[serviceId] = {
      kaId, offer: kind.toWire(read), ...(pending === undefined ? {} : { pending }), extending: extending ?? undefined,
      ...(isReached(reached) ? { reached } : {}),
    };
  }
  return records;
}

const messageOf = (err: unknown) => (err instanceof Error ? err.message : String(err));

export interface OfferJobDeps<S extends { serviceId: string } = OfferedService, O extends SignedOffer = ServiceOffer> {
  chain: MarketplaceChainAdapter;
  /** Where the kind's records file goes. */
  dir: string;
  assets: OfferAssets;
  /** The operational wallet that signs offers. */
  signer: string;
  peerId: string;
  /** The first backoff, in seconds: the seller's tick. */
  tickSeconds: number;
  /** The seller as the job reads it: its gate, its services of the kind, and their prices, this epoch's frozen. */
  seller: {
    gate(): { identityId: bigint; open: boolean; domain: MarketplaceDomain | undefined };
    services(): readonly S[];
    prices(serviceId: string, epoch: number): Promise<{ price: bigint; nextPrice: bigint }>;
  };
  /** The kind of offer the job keeps: `MODEL_OFFERS` for models'. */
  kind: OfferKind<S, O>;
  log?: (message: string) => void;
}

export class OfferJob<S extends { serviceId: string } = OfferedService, O extends SignedOffer = ServiceOffer> {
  /** What was published in the graph the offers go to, by service id. */
  private records: Record<string, AssetRecord> = {};
  /** What the file keeps of the graphs published to before, as it was read: written back as it is. */
  private others: Record<string, unknown> = {};
  /** service id => its last run's failure, and how many in a row. */
  private readonly failures = new Map<string, { problem: ListingProblem; message: string; count: number; retryAt: number }>();
  /** Services asked to run now (`publishNow`), whatever their backoff: each kept until a run tries it. */
  private readonly asked = new Set<string>();
  private readonly closed = new Set<string>();
  private readonly lock = new KeyedLock();
  private running: Promise<void> | undefined;
  private again = false;
  private stopped = false;
  private readonly kind: OfferKind<S, O>;

  constructor(private readonly deps: OfferJobDeps<S, O>) {
    this.kind = deps.kind;
  }

  private get file(): string {
    return join(this.deps.dir, this.kind.file);
  }

  /**
   * Read what was published in the graph the offers go to. Call once before the first run. A file it cannot read,
   * or a record of the graph's that does not hold an asset id and its offer as published, fails the load.
   */
  async load(): Promise<void> {
    await this.states.load();
    let text: string;
    try {
      text = await readFile(this.file, 'utf8');
    } catch (err) {
      if ((err as { code?: string }).code !== 'ENOENT') throw err;
      return;
    }
    const graphs: unknown = JSON.parse(text);
    if (!isObject(graphs)) throw new Error(`${this.file} holds no offers by graph`);
    const { [this.deps.assets.contextGraphId]: records, ...others } = graphs;
    this.records = recordsOf(this.kind, records, `${this.file}, in "${this.deps.assets.contextGraphId}",`, this.deps.log);
    this.others = others;
  }

  /** A service's offer as Operate shows it, in `epoch`. */
  listingOf(serviceId: string, epoch: number): Listing {
    const id = serviceId.toLowerCase();
    const record = this.records[id];
    const failure = this.failures.get(id);
    const offer = record ? this.kind.fromWire(record.offer) : undefined;
    const listed = !!offer && !offer.withdrawn && record!.pending === undefined && offer.validUntilEpoch >= epoch && !this.closed.has(id);
    return {
      listed,
      ...(record ? { kaId: record.kaId, validUntilEpoch: offer!.validUntilEpoch, withdrawn: offer!.withdrawn } : {}),
      ...(this.closed.has(id) ? { problem: 'not-core-node' as const } : {}),
      ...(failure ? { problem: failure.problem, message: failure.message, retryAt: failure.retryAt } : {}),
    };
  }

  /** A service's offer as last published, and its asset; `undefined` while none is. */
  publishedOf(serviceId: string): { kaId: string; offer: O } | undefined {
    const record = this.records[serviceId.toLowerCase()];
    return record && { kaId: record.kaId, offer: this.kind.fromWire(record.offer) };
  }

  private offeringStates: OfferingStates | undefined;

  /** What the operator set of each offering: a paused one is kept as any other, a withdrawn one as one the settings no longer name. */
  get states(): OfferingStates {
    this.offeringStates ??= new OfferingStates(this.deps.dir, this.deps.log);
    return this.offeringStates;
  }

  /**
   * Run now for one service, its backoff dropped; the other services keep theirs. It is kept until a run comes to it,
   * which reads then whether the service is withdrawn: so a run under way that is trying it already, and fails it
   * meanwhile, does not put it back to a backoff (the run after it tries it again), and one that has yet to come to it
   * tries what the operator set, never what was set when the run began.
   */
  publishNow(serviceId: string): void {
    const id = serviceId.toLowerCase();
    const failure = this.failures.get(id);
    if (failure) failure.retryAt = 0;
    this.asked.add(id);
    this.poke();
  }

  /** Start a run beside whatever else the seller does; one asked for while one runs follows it. `now` drops the backoffs. */
  poke(now = false): void {
    if (now) for (const f of this.failures.values()) f.retryAt = 0;
    if (this.stopped) return;
    if (this.running) {
      this.again = true;
      return;
    }
    this.running = (async () => {
      do {
        this.again = false;
        await this.run().catch((err: unknown) => this.deps.log?.(`[marketplace] the offers were not kept: ${messageOf(err)}`));
      } while (this.again && !this.stopped);
    })().finally(() => { this.running = undefined; });
  }

  /** Wait for the run in progress, and start no more. */
  async stop(): Promise<void> {
    this.stopped = true;
    await this.running;
  }

  /** One run over every service, the settings' and those withdrawn from them; runs take turns. */
  run(): Promise<void> {
    return this.lock.run('run', () => this.runNow());
  }

  /** The extensions of offers' assets the job paid for in `epoch`: how many, and the TRAC they paid. */
  extensionsIn(epoch: number): Promise<{ extended: number; trac: bigint }> {
    return offerExtensionsIn(this.deps.dir, epoch);
  }

  private async runNow(): Promise<void> {
    const gate = this.deps.seller.gate();
    const times = await this.deps.chain.getEpochTimes();
    const named = new Map(this.deps.seller.services().map((s) => [s.serviceId.toLowerCase(), s]));
    for (const serviceId of new Set([...named.keys(), ...Object.keys(this.records)])) {
      this.closed.delete(serviceId);
      if (!gate.open || gate.domain === undefined) {
        this.closed.add(serviceId);
        continue;
      }
      const failure = this.failures.get(serviceId);
      if (failure && times.now < failure.retryAt && !this.asked.has(serviceId)) continue;
      // Its withdrawal read and its ask taken in one step, when its turn comes: an action taken before then is what this
      // try publishes, and one taken after stays asked for the run after.
      const service = this.states.withdrawn(serviceId) ? undefined : named.get(serviceId);
      // A service added from an epoch on (its settings' `listFromEpoch`) is first published in that epoch, never before.
      if (service !== undefined && !this.records[serviceId] && ((service as { listFromEpoch?: number }).listFromEpoch ?? 0) > times.epoch) continue;
      this.asked.delete(serviceId);
      try {
        const unsent = await this.keep(serviceId, service, { identityId: gate.identityId, domain: gate.domain }, times);
        if (unsent) throw unsent;
        this.failures.delete(serviceId);
      } catch (err) {
        this.failed(serviceId, err, times.now);
      }
    }
  }

  /**
   * Steps 1 to 4 of the module comment for one service; `service` absent for one the settings no longer name. Answers
   * why an extension it still needs is not on chain (`sendAgain`), once the rest is done.
   */
  private async keep(
    serviceId: string,
    service: S | undefined,
    gate: { identityId: bigint; domain: MarketplaceDomain },
    times: { epoch: number; now: number },
  ): Promise<Error | undefined> {
    const kind = this.kind;
    const sent = sentOf(this.records[serviceId]);
    const extended = sent && await this.settleExtension(serviceId, sent, times.epoch);
    let unsent: Error | undefined;
    let record = this.records[serviceId];
    if (record?.pending !== undefined) {
      await this.deps.assets.recover(record.pending);
      await this.save(serviceId, { kaId: record.kaId, offer: record.offer });
      record = this.records[serviceId]!;
      this.deps.log?.(`[marketplace] the offer of ${serviceId} is on chain and its catalog record kept`);
    }
    const published = record ? kind.fromWire(record.offer) : undefined;
    if (!service && (!published || published.withdrawn)) return undefined;
    let validUntilEpoch = times.epoch + TERM_EPOCHS;
    if (record) {
      const kaId = BigInt(record.kaId);
      const { endEpoch } = await this.deps.chain.getKnowledgeAssetUpdateContext(kaId);
      // An endpoint behind the one with the receipt still has the old end epoch, in this run and in those soon after it.
      const { reached } = record;
      validUntilEpoch = Math.max(Number(endEpoch), typeof extended === 'number' ? extended : 0, reached && stillCounts(reached, times.epoch) ? reached.endEpoch : 0);
      if (validUntilEpoch < times.epoch) {
        // Buyers drop it already; one the settings still name is stuck there.
        if (!service) return undefined;
        throw Object.assign(new Error(`the asset of ${serviceId}'s offer expired after epoch ${validUntilEpoch}`), { code: 'OFFER_EXPIRED' });
      }
      const short = validUntilEpoch - times.epoch <= EXTEND_WITHIN_EPOCHS;
      const due = !!service && short;
      const unreadable = !sent && record.extending !== undefined;
      // It was sent for the term that was running out: with a longer one, it was mined, or isn't needed.
      if (unreadable && !short) await this.save(serviceId, record, null);
      if (due && extended === 'open') unsent = await this.sendAgain(serviceId, sent!, validUntilEpoch, times.epoch);
      else if (due && unreadable && validUntilEpoch > times.epoch) {
        unsent = new Error(`an extension of ${serviceId}'s offer was sent and its record cannot be read, so no other one is sent before epoch ${validUntilEpoch}, the asset's last: once the node's wallets have no transaction waiting, stop the node, remove the record's "extending" from ${join(basename(this.deps.dir), this.kind.file)} in the node's folder and start the node again`);
      } else if (due) {
        // One payment too many at worst, for more epochs, against an offer that ends.
        if (unreadable) this.deps.log?.(`[marketplace] the record of an extension sent for ${serviceId}'s offer cannot be read, and epoch ${times.epoch} is the asset's last: another one is sent, and if the first is mined, too, both are paid and the asset is stored for ${TERM_EPOCHS} epochs more`);
        const extension = await this.deps.chain.extendKnowledgeAssetLifetime(kaId, TERM_EPOCHS, {
          onBroadcast: (signed) => this.save(serviceId, this.records[serviceId]!, { ...signed, epoch: times.epoch }),
          onBeforeReplacementBroadcast: async ({ txHash }) => {
            const extending = sentOf(this.records[serviceId])!;
            await this.save(serviceId, this.records[serviceId]!, { ...extending, txHashes: [...extending.txHashes, txHash] });
          },
        });
        // The end epoch is read after the receipt, and that endpoint may be behind it: it is this many more at least.
        validUntilEpoch = Math.max(extension.endEpoch, validUntilEpoch + TERM_EPOCHS);
        await this.keepPaid(serviceId, {
          epoch: extension.epoch ?? times.epoch, kaId: record.kaId, tokenAmount: extension.tokenAmount.toString(), endEpoch: validUntilEpoch, txHash: extension.hash,
        }, undefined, extension.endEpoch);
      }
    }
    // A withdrawal keeps the schedule published; otherwise it is kept while it prices this epoch and the next as the seller does.
    const prices = service && await this.deps.seller.prices(serviceId, times.epoch);
    const schedule = published && (!prices
      || (scheduledPrice(published, times.epoch) === prices.price && scheduledPrice(published, times.epoch + 1) === prices.nextPrice))
      ? { pricePerUnit: published.pricePerUnit, priceEpoch: published.priceEpoch, ...(published.nextPricePerUnit === undefined ? {} : { nextPricePerUnit: published.nextPricePerUnit }) }
      : { pricePerUnit: prices!.price, priceEpoch: times.epoch, ...(prices!.nextPrice === prices!.price ? {} : { nextPricePerUnit: prices!.nextPrice }) };
    const desired = {
      seller: gate.identityId, serviceId, ...kind.terms(service ?? published!), peerId: this.deps.peerId,
      ...schedule, validUntilEpoch, withdrawn: !service,
    } as UnsignedOffer<O>;
    // An offer another wallet signed, as before the node's signing wallet changed, is signed again: buyers drop one whose signer is retired.
    if (published && kind.sameTerms(published, desired) && kind.signerOf(gate.domain, published)?.toLowerCase() === this.deps.signer.toLowerCase()) return unsent;
    const offer = await kind.sign(this.deps.chain, this.deps.signer, gate.domain, { ...desired, signedAt: Math.max(times.now, (published?.signedAt ?? 0) + 1) } as Omit<O, 'signature'>);
    try {
      const { kaId } = await this.deps.assets.publish(`offer-${serviceId}`, kind.quads(offer));
      await this.save(serviceId, { kaId: kaId.toString(), offer: kind.toWire(offer) });
    } catch (err) {
      // Confirmed on chain, its catalog record owed: kept as published, and finished at the next run, never sent again.
      const pending = catalogPendingOf(err);
      if (pending) await this.save(serviceId, { kaId: pending.kaId, offer: kind.toWire(offer), pending: pending.evidence });
      throw err;
    }
    this.deps.log?.(`[marketplace] ${offer.withdrawn ? 'withdrew' : 'published'} the offer of ${serviceId}, valid through epoch ${offer.validUntilEpoch}`);
    return unsent;
  }

  /**
   * What became of an extension sent before: the asset's end epoch once it is mined, what it paid then kept; `open`
   * while it can still be mined, or the chain can't be asked; `undefined` once it can't be, so a new one may go. `now`
   * is the running epoch.
   */
  private async settleExtension(serviceId: string, sent: SentExtension, now: number): Promise<number | 'open' | undefined> {
    const outcome = await this.deps.chain.getKnowledgeAssetExtensionOutcome(sent).catch((err: unknown) => {
      this.deps.log?.(`[marketplace] what became of the extension of ${serviceId}'s offer cannot be read: ${messageOf(err)}`);
      return null;
    });
    if (outcome === null) return 'open';
    if ('never' in outcome) {
      await this.save(serviceId, this.records[serviceId]!, null);
      return undefined;
    }
    const { hash, endEpoch: shownNow } = outcome.mined;
    const last = sent.again ?? sent;
    const epoch = outcome.mined.epoch ?? (shownNow !== undefined && shownNow < last.endEpoch + TERM_EPOCHS ? sent.epoch : last.epoch);
    // Mined before the epoch in which `sendAgain` took it for a later term: that term's end epoch has it already, unless
    // an endpoint that was behind gave it. It adds its epochs to what it was signed for in any case.
    const reached = shownNow === undefined
      ? { endEpoch: Math.max(sent.endEpoch + TERM_EPOCHS, last.endEpoch + (epoch < last.epoch ? 0 : TERM_EPOCHS)), epoch }
      : { endEpoch: shownNow, epoch: now };
    // The asset moved by less than this one adds: somebody else's extension, and nothing this seller paid.
    if (shownNow !== undefined && shownNow < sent.endEpoch + TERM_EPOCHS) {
      await this.save(serviceId, { ...this.records[serviceId]!, reached }, null);
      return shownNow;
    }
    const shown = Number((await this.deps.chain.getKnowledgeAssetUpdateContext(BigInt(sent.kaId))).endEpoch);
    await this.keepPaid(serviceId, { epoch, kaId: sent.kaId, tokenAmount: sent.tokenAmount, endEpoch: reached.endEpoch, txHash: hash }, reached, shown);
    return stillCounts(reached, now) ? reached.endEpoch : shown;
  }

  /**
   * Send an open extension again as it was signed, in case it was dropped, for an asset that lasts through `endEpoch`:
   * later than when it was signed if somebody else extended it since, and then it is this term's extension (`again`),
   * while what it was signed for stays: by that alone the chain tells whether it was mined before. Answers why it is
   * not on chain: it was refused, or not mined by the epoch after.
   */
  private async sendAgain(serviceId: string, sent: SentExtension, endEpoch: number, epoch: number): Promise<Error | undefined> {
    const last = sent.again ?? sent;
    const since = endEpoch > last.endEpoch ? epoch : last.epoch;
    if (endEpoch > last.endEpoch) await this.save(serviceId, this.records[serviceId]!, { ...sent, again: { endEpoch, epoch } });
    try {
      await this.deps.chain.rebroadcastReceiptBatch(sent.signedTx);
    } catch (err) {
      return err instanceof Error ? err : new Error(String(err));
    }
    return epoch > since ? new Error(`the extension of ${serviceId}'s offer, sent in epoch ${since}, is not mined yet`) : undefined;
  }

  /**
   * Keep what a mined extension paid, for the earnings, in the epoch it was paid in (the one it was sent in when the
   * chain cannot tell). One that cannot be kept is logged, tried again at the next run, and the run goes on. It is
   * settled once the chain shows the new end epoch: an endpoint that is behind would have the next run extend again.
   */
  private async keepPaid(
    serviceId: string, extension: Omit<OfferExtension, 'serviceId'>, { endEpoch, epoch }: Reached = extension, shown = endEpoch,
  ): Promise<void> {
    this.deps.log?.(`[marketplace] the asset of ${serviceId}'s offer is stored through epoch ${endEpoch}`);
    try {
      const extending = sentOf(this.records[serviceId]);
      await keepOfferExtension(this.deps.dir, { ...extension, serviceId }, extending?.txHashes);
      if (shown >= endEpoch) await this.save(serviceId, { ...this.records[serviceId]!, reached: { endEpoch, epoch } }, null);
    } catch (err) {
      this.deps.log?.(`[marketplace] what extending ${serviceId}'s offer paid was not kept: ${messageOf(err)}`);
    }
  }

  /** A failed run: why, logged when the reason changes, and when it is tried again. */
  private failed(serviceId: string, err: unknown, now: number): void {
    const problem = listingProblemOf(err);
    const before = this.failures.get(serviceId);
    const count = (before?.count ?? 0) + 1;
    const wait = Math.min(this.deps.tickSeconds * 2 ** (count - 1), MAX_OFFER_BACKOFF_SECONDS);
    this.failures.set(serviceId, { problem, message: messageOf(err), count, retryAt: now + wait });
    if (before?.problem !== problem) this.deps.log?.(`[marketplace] the offer of ${serviceId} was not kept (${problem}), tried again in ${wait} s: ${messageOf(err)}`);
  }

  /**
   * Keep one service's record on disk, under its graph: written beside the file, synced, then renamed over it. An
   * extension sent stays in it until `extending` is another one, or `null`, and so does what the last one reached,
   * until the service has another asset.
   */
  private async save(serviceId: string, record: AssetRecord, extending: unknown = this.records[serviceId]?.extending): Promise<void> {
    const before = this.records[serviceId];
    const reached = record.reached ?? (before?.kaId === record.kaId ? before.reached : undefined);
    const records = { ...this.records, [serviceId]: { ...record, extending: extending ?? undefined, reached } };
    await writeDurably(this.file, `${JSON.stringify({ ...this.others, [this.deps.assets.contextGraphId]: records }, null, 2)}\n`);
    this.records = records;
  }
}
