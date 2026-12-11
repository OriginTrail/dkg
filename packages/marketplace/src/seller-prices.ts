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
  private frozen: FrozenPrices = {};
  private standing: StandingPrices = {};
  private updating: { serviceId: string; fromEpoch: number } | undefined;

  constructor(dir: string, private readonly epoch: () => Promise<number>, private readonly log?: (line: string) => void) {
    this.frozenFile = join(dir, 'seller-prices.json');
    this.standingFile = join(dir, 'seller-standing-prices.json');
  }

  async load(
    services: readonly ServicePrice[],
    unresolved: readonly { operation: OperationIdentity; pricePerUnit: bigint }[],
  ): Promise<void> {
    this.frozen = await this.read(this.frozenFile, pricesFrom);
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
      const byEpoch = this.frozen[id];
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
    if (changed) await this.write(this.frozenFile, this.frozen);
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
      this.updating = { serviceId: service.serviceId, fromEpoch: next };
      try { await this.storeNext(service, next, price, standing); }
      finally { this.updating = undefined; }
    });
  }

  private async storeNext(service: ServicePrice, next: number, price: bigint, standing: boolean): Promise<void> {
    const current = await this.epoch();
    if (current >= next) throw new MarketplaceRefusal('EpochStarted', [service.serviceId, String(next)]);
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
  }

  private frozenAt(service: ServicePrice, epoch: number): bigint | undefined {
    const stored = this.frozen[service.serviceId]?.[String(epoch)];
    if (stored === undefined) return undefined;
    // A legacy quote at the activation epoch may still be superseded by a
    // write in progress. Only that service and affected epochs need to wait.
    if (this.updating?.serviceId === service.serviceId && epoch >= this.updating.fromEpoch) return undefined;
    const { price } = this.resolve(service, epoch);
    return price.toString() === stored ? price : undefined;
  }

  private withNext(service: ServicePrice, epoch: number, price: bigint): PricePair {
    const next = this.resolve(service, epoch + 1);
    return { price, nextPrice: next.price, nextPriceSource: next.source, standing: next.standing };
  }

  private resolve(service: ServicePrice, epoch: number): ResolvedPrice {
    const frozen = this.frozen[service.serviceId]?.[String(epoch)];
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
    const { price } = this.resolve(service, epoch);
    const byEpoch = this.frozen[service.serviceId];
    if (byEpoch?.[String(epoch)] !== price.toString()) {
      const frozen = { ...this.frozen, [service.serviceId]: { ...byEpoch, [String(epoch)]: price.toString() } };
      await this.write(this.frozenFile, frozen);
      this.frozen = frozen;
    }
    return price;
  }

  private async read<T extends object>(file: string, parse: (text: string) => T | null): Promise<T> {
    let text: string;
    try {
      text = await readFile(file, 'utf8');
    } catch (error) {
      if ((error as { code?: string }).code !== 'ENOENT') throw error;
      return {} as T;
    }
    const read = parse(text);
    if (read !== null) return read;
    let where: string;
    try { where = `it was moved to ${await setAside(file)}`; }
    catch (error) { where = `it could not be moved aside (${error instanceof Error ? error.message : String(error)})`; }
    this.log?.(`[marketplace] the seller's prices ${file} could not be read; ${where}`);
    return {} as T;
  }

  private write(file: string, data: object): Promise<void> {
    return writeDurably(file, `${JSON.stringify(data, null, 2)}\n`);
  }
}
