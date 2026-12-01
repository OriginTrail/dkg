// SPDX-License-Identifier: Apache-2.0
import {
  chainEventLogTopicSetVersion, extendChainEventLogCoverage, findChainEventLogCoverage,
  type ChainEventLogCoverage,
  normalizeChainEventLogAddress,
  normalizeChainEventLogHash,
  type ChainEventLogTopicSet,
} from './chain-event-log.js';

const FAMILY_VERSION = 'dkg-chain-event-log-family-sets-v2';

/** One opaque cursor field, with independently comparable filters for each family. */
export function chainEventLogRegistryVersion(
  global: ChainEventLogTopicSet,
  families: ReadonlyArray<readonly [string, ChainEventLogTopicSet]>,
): string {
  return JSON.stringify([
    FAMILY_VERSION,
    chainEventLogTopicSetVersion(global),
    families.map(([family, filter]) => [family, chainEventLogTopicSetVersion(filter)] as const)
      .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0),
  ]);
}

function legacyFilter(version: unknown): ChainEventLogTopicSet | undefined {
  if (typeof version !== 'string') return undefined;
  let value: unknown;
  try { value = JSON.parse(version); } catch { return undefined; }
  if (!Array.isArray(value) || value.length !== 3 || value[0] !== 'dkg-chain-event-log-topic-set-v1'
    || !Array.isArray(value[1]) || !Array.isArray(value[2])
    || !value[1].every(address => normalizeChainEventLogAddress(address) === address)
    || !value[2].every(topic => normalizeChainEventLogHash(topic) === topic)) return undefined;
  return { addresses: value[1], topic0: value[2] };
}

function familyFilters(version: string): Map<string, string> | undefined {
  let value: unknown;
  try { value = JSON.parse(version); } catch { return undefined; }
  if (!Array.isArray(value) || value.length !== 3 || value[0] !== FAMILY_VERSION
    || legacyFilter(value[1]) === undefined || !Array.isArray(value[2])) return undefined;
  const global = legacyFilter(value[1])!;
  const families = new Map<string, string>();
  for (const row of value[2]) {
    if (!Array.isArray(row) || row.length !== 2 || typeof row[0] !== 'string'
      || families.has(row[0]) || legacyFilter(row[1]) === undefined) return undefined;
    const filter = legacyFilter(row[1])!;
    if (!filter.addresses.every(address => global.addresses.includes(address))
      || !filter.topic0.every(topic => global.topic0.includes(topic))) return undefined;
    families.set(row[0], row[1]);
  }
  return families;
}

/** Whether old coverage proves the same family's current filter was fetched.
 * Legacy pages fetched the global address/topic cross product, even during
 * per-address backfill. An existing coverage row can therefore migrate when
 * that global filter contained every address and topic the family now needs.
 * Missing family rows remain missing; this function does not invent coverage.
 */
export function chainEventLogFamilyCoverageMatches(
  previous: string | undefined,
  current: string,
  family: string,
): boolean {
  if (previous === undefined) return false;
  const next = familyFilters(current)?.get(family);
  if (next === undefined) return false;
  const heldFamilies = familyFilters(previous);
  if (heldFamilies !== undefined) return heldFamilies.get(family) === next;
  const oldFilter = legacyFilter(previous), nextFilter = legacyFilter(next);
  return oldFilter !== undefined && nextFilter !== undefined
    && nextFilter.addresses.every(address => oldFilter.addresses.includes(address))
    && nextFilter.topic0.every(topic => oldFilter.topic0.includes(topic));
}

/** Extend only ranges actually fetched, retaining history under compatible family filters. */
export function extendChainEventLogFamilyCoverage(input: {
  readonly previous: readonly ChainEventLogCoverage[];
  readonly previousVersion: string | undefined;
  readonly currentVersion: string;
  readonly families: ReadonlyArray<{
    readonly family: string;
    readonly addresses: ReadonlyArray<{ readonly address: string; readonly floorBlock: number }>;
  }>;
  readonly lookedFrom: ReadonlyMap<string, number>;
  readonly lookedThrough: ReadonlyMap<string, number>;
}): readonly ChainEventLogCoverage[] {
  const extended: ChainEventLogCoverage[] = [];
  for (const { family, addresses } of input.families) {
    const retain = chainEventLogFamilyCoverageMatches(input.previousVersion, input.currentVersion, family);
    for (const { address, floorBlock } of addresses) {
      const from = input.lookedFrom.get(address), through = input.lookedThrough.get(address);
      // A retired address claims nothing above the ceiling established by its
      // Hub rebind. Omitting it leaves its previously held coverage untouched.
      if (from === undefined || through === undefined || through < from) continue;
      const next: ChainEventLogCoverage = {
        family, address, floorBlock, coveredFromBlock: from, coveredThroughBlock: through,
      };
      const held = retain ? findChainEventLogCoverage(input.previous, family, address) : undefined;
      extended.push(extendChainEventLogCoverage(held, next));
    }
  }
  return Object.freeze(extended);
}
