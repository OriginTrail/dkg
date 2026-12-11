// SPDX-License-Identifier: Apache-2.0

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { MarketplaceRefusal } from './buyer.js';
import { KeyedLock, setAside, writeDurably } from './journal.js';
import { pricesFrom } from './seller-results.js';

interface ServicePrice {
  readonly serviceId: string;
  readonly pricePerUnit: bigint;
}

interface StandingPrice {
  readonly fromEpoch: number;
  readonly price: string;
  readonly configured: string;
  /** An older release may already have stored a quote for the next epoch. */
  readonly replacedLegacyPrice?: string;
}

type StandingPrices = Record<string, StandingPrice>;
type FrozenPrices = Record<string, Record<string, string>>;
type ResolvedPrice = { readonly price: bigint; readonly source: 'config' | 'set' };

function standingPricesFrom(text: string): StandingPrices | null {
  let value: unknown;
  try { value = JSON.parse(text); } catch { return null; }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const wei = (raw: unknown): raw is string => typeof raw === 'string' && /^\d+$/.test(raw);
  for (const [serviceId, row] of Object.entries(value)) {
    if (!/^0x[0-9a-f]{64}$/.test(serviceId) || !row || typeof row !== 'object' || Array.isArray(row)
      || !Number.isSafeInteger(row.fromEpoch) || row.fromEpoch < 0 || !wei(row.price) || !wei(row.configured)
      || (row.replacedLegacyPrice !== undefined && !wei(row.replacedLegacyPrice))) return null;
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

  constructor(dir: string, private readonly epoch: () => Promise<number>, private readonly log?: (line: string) => void) {
    this.frozenFile = join(dir, 'seller-prices.json');
    this.standingFile = join(dir, 'seller-standing-prices.json');
  }

  async load(services: readonly ServicePrice[]): Promise<void> {
    this.frozen = await this.read(this.frozenFile, pricesFrom);
    const previous = await this.read(this.standingFile, standingPricesFrom);
    const configured = new Map(services.map(service => [service.serviceId, service.pricePerUnit.toString()]));
    this.standing = Object.fromEntries(Object.entries(previous).filter(([id, price]) => configured.get(id) === price.configured));
    if (Object.keys(previous).length !== Object.keys(this.standing).length) {
      await this.write(this.standingFile, this.standing);
    }
  }

  async at(service: ServicePrice, epoch: number, current: number): Promise<bigint> {
    if (epoch !== current) return this.resolve(service, epoch).price;
    return this.lock.run('prices', () => this.freeze(service, epoch));
  }

  async pair(service: ServicePrice, epoch: number): Promise<{ price: bigint; nextPrice: bigint; nextPriceSource: 'config' | 'set' }> {
    return this.lock.run('prices', async () => {
      const price = await this.freeze(service, epoch);
      const next = this.resolve(service, epoch + 1);
      return { price, nextPrice: next.price, nextPriceSource: next.source };
    });
  }

  async setNext(service: ServicePrice, price: bigint): Promise<void> {
    const next = await this.epoch() + 1;
    await this.lock.run('prices', async () => {
      const current = await this.epoch();
      if (current >= next) throw new MarketplaceRefusal('EpochStarted', [service.serviceId, String(next)]);
      // Materialize today's previous schedule before replacing it, even if
      // nobody has asked for a quote yet this epoch.
      await this.freeze(service, current);
      if (await this.epoch() >= next) throw new MarketplaceRefusal('EpochStarted', [service.serviceId, String(next)]);
      const configured = service.pricePerUnit.toString();
      const legacy = this.frozen[service.serviceId]?.[String(next)];
      const standing = { ...this.standing };
      if (price === service.pricePerUnit && legacy === undefined) {
        delete standing[service.serviceId];
      } else {
        standing[service.serviceId] = {
          fromEpoch: next, price: price.toString(), configured,
          ...(legacy === undefined ? {} : { replacedLegacyPrice: legacy }),
        };
      }
      await this.write(this.standingFile, standing);
      this.standing = standing;
    });
  }

  private resolve(service: ServicePrice, epoch: number): ResolvedPrice {
    const frozen = this.frozen[service.serviceId]?.[String(epoch)];
    const setting = this.standing[service.serviceId];
    const active = setting && setting.configured === service.pricePerUnit.toString() && setting.fromEpoch <= epoch;
    const settingApplies = active && (frozen === undefined || (epoch === setting.fromEpoch && frozen === setting.replacedLegacyPrice));
    if (settingApplies) return { price: BigInt(setting.price), source: setting.price === setting.configured ? 'config' : 'set' };
    if (frozen !== undefined) return { price: BigInt(frozen), source: 'set' };
    return { price: service.pricePerUnit, source: 'config' };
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
    this.log?.(`[marketplace] the seller's prices ${file} could not be read; ${where}, and this epoch's prices are frozen again from the settings`);
    return {} as T;
  }

  private write(file: string, data: object): Promise<void> {
    return writeDurably(file, `${JSON.stringify(data, null, 2)}\n`);
  }
}
