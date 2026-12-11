// SPDX-License-Identifier: Apache-2.0

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { MarketplaceRefusal } from './buyer.js';
import { KeyedLock, setAside, writeDurably } from './journal.js';
import { pricesFrom } from './seller-results.js';

interface ServicePrice {
  readonly serviceId: string;
  readonly pricePerUnit: bigint;
  readonly operation?: OperationIdentity;
}

interface OperationIdentity {
  readonly contextGraphId: string;
  readonly operationIri: string;
}

interface PriceChange {
  readonly fromEpoch: number;
  readonly price: string;
}

interface PriceSchedule {
  readonly configured: string;
  readonly operation?: OperationIdentity;
  readonly standing?: PriceChange;
  readonly change: PriceChange & { readonly standing: boolean };
}

type StandingPrices = Record<string, PriceSchedule>;
type FrozenPrices = Record<string, Record<string, string>>;
type ResolvedPrice = { readonly price: bigint; readonly source: 'config' | 'set'; readonly standing: boolean };
type PricePair = { price: bigint; nextPrice: bigint; nextPriceSource: 'config' | 'set'; standing: boolean };

function standingPricesFrom(text: string): StandingPrices | null {
  let value: unknown;
  try { value = JSON.parse(text); } catch { return null; }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const wei = (raw: unknown): raw is string => typeof raw === 'string' && /^\d+$/.test(raw);
  const change = (raw: Partial<PriceChange> | undefined): boolean =>
    typeof raw?.fromEpoch === 'number' && Number.isSafeInteger(raw.fromEpoch) && raw.fromEpoch >= 0 && wei(raw.price);
  for (const [serviceId, row] of Object.entries(value)) {
    if (!/^0x[0-9a-f]{64}$/.test(serviceId) || !row || typeof row !== 'object' || Array.isArray(row)
      || !wei(row.configured) || !change(row.change) || typeof row.change.standing !== 'boolean'
      || (row.standing !== undefined && !change(row.standing))
      || (row.operation !== undefined && (typeof row.operation?.contextGraphId !== 'string'
        || typeof row.operation?.operationIri !== 'string'))) return null;
  }
  return value as StandingPrices;
}

/** Owns a seller's frozen quotes and the standing price schedule. */
export class SellerPrices {
  private readonly lock = new KeyedLock();
  private readonly frozenFile: string;
  private readonly standingFile: string;
  private quotesOnDisk: FrozenPrices = {};
  private standing: StandingPrices = {};
  // The latest price verified against the schedule for each service. The
  // legacy file can also contain pending quotes, so load does not promote
  // records until a caller supplies an observed current epoch.
  private readonly committed = new Map<string, { epoch: number; price: bigint }>();

  constructor(dir: string, private readonly epoch: () => Promise<number>, private readonly log?: (line: string) => void) {
    this.frozenFile = join(dir, 'seller-prices.json');
    this.standingFile = join(dir, 'seller-standing-prices.json');
  }

  async load(
    services: readonly ServicePrice[],
    unresolved: readonly { operation: OperationIdentity; pricePerUnit: bigint }[],
  ): Promise<void> {
    this.quotesOnDisk = await this.read(this.frozenFile, pricesFrom);
    this.committed.clear();
    const previous = await this.read(this.standingFile, standingPricesFrom);
    this.standing = {};
    const configured = new Map(services.map(service => [service.serviceId.toLowerCase(), service.pricePerUnit.toString()]));
    const discarded: Array<[string, PriceSchedule]> = [];
    for (const [id, schedule] of Object.entries(previous)) {
      const kept = configured.has(id)
        ? configured.get(id) === schedule.configured
        : unresolved.some(({ operation, pricePerUnit }) => pricePerUnit.toString() === schedule.configured
          && operation.contextGraphId === schedule.operation?.contextGraphId && operation.operationIri === schedule.operation.operationIri);
      if (kept) this.standing[id] = schedule;
      else discarded.push([id, schedule]);
    }
    if (discarded.length === 0) return;
    // A future legacy quote superseded by the change must not surface again.
    // Keep a current or past quote already frozen at the price buyers paid.
    let current: number | undefined;
    let changed = false;
    for (const [id, { change: { fromEpoch, price } }] of discarded) {
      const byEpoch = this.quotesOnDisk[id];
      if (!byEpoch) continue;
      const frozen = byEpoch[String(fromEpoch)];
      if (frozen === undefined) continue;
      if (frozen === price && fromEpoch <= (current ??= await this.epoch())) continue;
      delete byEpoch[String(fromEpoch)];
      changed = true;
    }
    // Keep the legacy quote file readable on rollback. If the second write
    // fails, retrying load still sees the old schedule and cannot revive a
    // superseded quote.
    if (changed) await this.write(this.frozenFile, this.quotesOnDisk);
    await this.write(this.standingFile, this.standing);
  }

  async at(service: ServicePrice, epoch: number): Promise<bigint> {
    return this.frozenAt(service, epoch) ?? this.lock.run('prices', () => this.freeze(service, epoch));
  }

  async pair(service: ServicePrice, epoch: number): Promise<PricePair> {
    const price = this.frozenAt(service, epoch);
    if (price !== undefined) return this.withNext(service, epoch, price);
    return this.lock.run('prices', async () => this.withNext(service, epoch, await this.freeze(service, epoch)));
  }

  async setNext(service: ServicePrice, price: bigint, standing: boolean): Promise<void> {
    const next = await this.epoch() + 1;
    await this.lock.run('prices', async () => {
      const current = await this.epoch();
      if (current >= next || (this.committed.get(service.serviceId)?.epoch ?? -1) >= next) {
        throw new MarketplaceRefusal('EpochStarted', [service.serviceId, String(next)]);
      }
      // Materialize today's previous schedule before replacing it, even if
      // nobody has asked for a quote yet this epoch.
      await this.freeze(service, current);
      if (await this.epoch() >= next) throw new MarketplaceRefusal('EpochStarted', [service.serviceId, String(next)]);
      const configured = service.pricePerUnit.toString();
      const previous = this.standing[service.serviceId];
      const prior = previous?.change.standing && previous.change.fromEpoch <= current ? previous.change : previous?.standing;
      const schedule: PriceSchedule = {
        configured,
        operation: service.operation,
        standing: prior && prior.price !== configured ? { fromEpoch: prior.fromEpoch, price: prior.price } : undefined,
        change: { fromEpoch: next, price: price.toString(), standing },
      };
      const schedules = { ...this.standing, [service.serviceId]: schedule };
      await this.write(this.standingFile, schedules);
      this.standing = schedules;
    });
  }

  private frozenAt(service: ServicePrice, epoch: number): bigint | undefined {
    const current = this.committed.get(service.serviceId);
    return current?.epoch === epoch ? current.price : undefined;
  }

  private withNext(service: ServicePrice, epoch: number, price: bigint): PricePair {
    const next = this.resolve(service, epoch + 1);
    return { price, nextPrice: next.price, nextPriceSource: next.source, standing: next.standing };
  }

  private resolve(service: ServicePrice, epoch: number): ResolvedPrice {
    const frozen = this.quotesOnDisk[service.serviceId]?.[String(epoch)];
    const schedule = this.standing[service.serviceId];
    const active = schedule?.configured === service.pricePerUnit.toString() ? schedule : undefined;
    const change = active?.change;
    if (change?.fromEpoch === epoch) {
      return { price: BigInt(change.price), source: change.standing && change.price === active?.configured ? 'config' : 'set', standing: change.standing };
    }
    if (frozen !== undefined) return { price: BigInt(frozen), source: 'set', standing: false };
    const standing = change?.standing && change.fromEpoch < epoch ? change : active?.standing;
    if (standing && standing.fromEpoch <= epoch && standing.price !== active?.configured) {
      return { price: BigInt(standing.price), source: 'set', standing: true };
    }
    return { price: service.pricePerUnit, source: 'config', standing: true };
  }

  private async freeze(service: ServicePrice, epoch: number): Promise<bigint> {
    const cached = this.frozenAt(service, epoch);
    if (cached !== undefined) return cached;
    const { price } = this.resolve(service, epoch);
    const byEpoch = this.quotesOnDisk[service.serviceId];
    if (byEpoch?.[String(epoch)] !== price.toString()) {
      const frozen = { ...this.quotesOnDisk, [service.serviceId]: { ...byEpoch, [String(epoch)]: price.toString() } };
      await this.write(this.frozenFile, frozen);
      this.quotesOnDisk = frozen;
    }
    const retained = this.committed.get(service.serviceId);
    if (!retained || retained.epoch < epoch) {
      this.committed.set(service.serviceId, { epoch, price });
    }
    return price;
  }

  private async read<Value>(file: string, parse: (text: string) => Record<string, Value> | null): Promise<Record<string, Value>> {
    let text: string;
    try {
      text = await readFile(file, 'utf8');
    } catch (error) {
      if ((error as { code?: string }).code !== 'ENOENT') throw error;
      return {};
    }
    const read = parse(text);
    if (read !== null) return read;
    let where: string;
    try { where = `it was moved to ${await setAside(file)}`; }
    catch (error) { where = `it could not be moved aside (${error instanceof Error ? error.message : String(error)})`; }
    this.log?.(`[marketplace] the seller's prices ${file} could not be read; ${where}`);
    return {};
  }

  private write(file: string, data: object): Promise<void> {
    return writeDurably(file, `${JSON.stringify(data, null, 2)}\n`);
  }
}
