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

interface DecodedFilter {
  readonly version: string;
  readonly filter: ChainEventLogTopicSet;
}
type DecodedRegistry = { readonly kind: 'legacy'; readonly global: DecodedFilter }
  | { readonly kind: 'families'; readonly global: DecodedFilter; readonly families: ReadonlyMap<string, DecodedFilter> };

function parseVersion(version: string): unknown {
  try { return JSON.parse(version); } catch { return undefined; }
}

function decodeFilterValue(value: unknown, version: string): DecodedFilter | undefined {
  if (!Array.isArray(value) || value.length !== 3 || value[0] !== 'dkg-chain-event-log-topic-set-v1'
    || !Array.isArray(value[1]) || !Array.isArray(value[2])
    || !value[1].every(address => normalizeChainEventLogAddress(address) === address)
    || !value[2].every(topic => normalizeChainEventLogHash(topic) === topic)) return undefined;
  return { version, filter: { addresses: value[1], topic0: value[2] } };
}

function decodeFilter(version: unknown): DecodedFilter | undefined {
  return typeof version === 'string' ? decodeFilterValue(parseVersion(version), version) : undefined;
}

function containsFilter(held: ChainEventLogTopicSet, needed: ChainEventLogTopicSet): boolean {
  return needed.addresses.every(address => held.addresses.includes(address))
    && needed.topic0.every(topic => held.topic0.includes(topic));
}

/** Persistence boundary: validate once and retain both the decoded filter and its exact version. */
function decodeRegistry(version: string | undefined): DecodedRegistry | undefined {
  if (version === undefined) return undefined;
  const value = parseVersion(version);
  const legacy = decodeFilterValue(value, version);
  if (legacy !== undefined) return { kind: 'legacy', global: legacy };
  if (!Array.isArray(value) || value.length !== 3 || value[0] !== FAMILY_VERSION || !Array.isArray(value[2])) return undefined;
  const global = decodeFilter(value[1]);
  if (global === undefined) return undefined;
  const families = new Map<string, DecodedFilter>();
  for (const row of value[2]) {
    if (!Array.isArray(row) || row.length !== 2 || typeof row[0] !== 'string' || families.has(row[0])) return undefined;
    const filter = decodeFilter(row[1]);
    if (filter === undefined || !containsFilter(global.filter, filter.filter)) return undefined;
    families.set(row[0], filter);
  }
  return { kind: 'families', global, families };
}

/** Legacy pages fetched the global address/topic cross product, even during
 * per-address backfill. Existing rows migrate only when that filter contained
 * the family's current addresses and topics. A missing row is never invented.
 */
function compatibleFamilies(previous: string | undefined, current: string): ReadonlySet<string> {
  const held = decodeRegistry(previous), next = decodeRegistry(current);
  const compatible = new Set<string>();
  if (held === undefined || next?.kind !== 'families') return compatible;
  for (const [family, needed] of next.families) {
    const matches = held.kind === 'legacy' ? containsFilter(held.global.filter, needed.filter)
      : held.families.get(family)?.version === needed.version;
    if (matches) compatible.add(family);
  }
  return compatible;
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
  const compatible = compatibleFamilies(input.previousVersion, input.currentVersion);
  const extended: ChainEventLogCoverage[] = [];
  for (const { family, addresses } of input.families) {
    const retain = compatible.has(family);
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
