// Browse's list from what the node already answers: search over services
// and sellers, four filters, a sort, models apart from knowledge, and the
// sellers with what matters about them now. Filters and search run in the
// page; the node is asked nothing more.
import type { Budget, CatalogAnswer, Service } from '../../api/types.js';
import type { SellerSummary } from '../../api/pending-types.js';
import { isKnowledge, sellerLabel, serviceName } from './bits.js';
import { sellerName } from '../../shared.js';

export type Filter = 'all' | 'plan' | 'tools' | 'verified';
export type Sort = 'price' | 'name' | 'sellers';
export const FILTERS: ReadonlyArray<{ id: Filter; key: 'browse.filter.all' | 'browse.filter.plan' | 'browse.filter.tools' | 'browse.filter.verified' }> = [
  { id: 'all', key: 'browse.filter.all' },
  { id: 'plan', key: 'browse.filter.plan' },
  { id: 'tools', key: 'browse.filter.tools' },
  { id: 'verified', key: 'browse.filter.verified' },
];

/** A seller of the list: its summary where the node gives one, else what the catalog's offers say of it. */
export interface SellerRow { identityId: number; name: string | null; available: boolean | null; summary: SellerSummary | null }

export const sellersOf = (s: Service): number[] => [...new Set(s.offers.map((o) => o.seller))];

/** Every seller in this epoch's catalog, with the node's summary where it has one. */
export function sellerRows(catalog: CatalogAnswer, summaries: SellerSummary[] | null): SellerRow[] {
  const seen = new Map<number, boolean | null>();
  for (const o of catalog.services.flatMap((s) => s.offers)) {
    const was = seen.get(o.seller);
    seen.set(o.seller, was === true || o.available === true ? true : was === false || o.available === false ? false : null);
  }
  for (const s of summaries ?? []) if (!seen.has(s.identityId)) seen.set(s.identityId, s.available);
  return [...seen.entries()].sort((a, b) => a[0] - b[0]).map(([id, available]) => {
    const summary = summaries?.find((s) => s.identityId === id) ?? null;
    return { identityId: id, name: summary?.name ?? null, available: summary?.available ?? available, summary };
  });
}

/** What a search matches: a service's name and URN or IRI, its graph, and its sellers' names and numbers. */
function matches(s: Service, q: string, names: Map<number, string | null>): boolean {
  if (!q) return true;
  const hay = [serviceName(s), s.label, s.call?.contextGraphId ?? '', s.call?.target ?? '',
    ...sellersOf(s).flatMap((id) => [sellerLabel(id, names.get(id)), sellerName(id), `#${id}`])].join(' ').toLowerCase();
  return q.toLowerCase().split(/\s+/).filter(Boolean).every((w) => hay.includes(w));
}

/** Whether a seller row matches the search: its name, its number. */
export const sellerMatches = (r: SellerRow, q: string): boolean =>
  !q || q.toLowerCase().split(/\s+/).filter(Boolean).every((w) => `${sellerLabel(r.identityId, r.name)} ${sellerName(r.identityId)} #${r.identityId}`.toLowerCase().includes(w));

export interface Listing { models: Service[]; knowledge: Service[]; sellerCount: number }

/** The catalog as the search, filter and sort ask, models apart from knowledge. */
export function listing(catalog: CatalogAnswer, o: { q: string; filter: Filter; sort: Sort; onPlan: ReadonlySet<string>; names: Map<number, string | null> }): Listing {
  const keep = catalog.services.filter((s) => {
    if (!matches(s, o.q.trim(), o.names)) return false;
    if (o.filter === 'plan') return o.onPlan.has(s.serviceId) || !!s.covered;
    // Only models a seller's quote says take tool calls: one whose support is not known yet is left out.
    if (o.filter === 'tools') return !isKnowledge(s) && s.tools === true;
    if (o.filter === 'verified') return !isKnowledge(s) && s.offers.length > 0 && s.offers.every((x) => x.provenance === 'weights-pinned');
    return true;
  });
  const by = (a: Service, b: Service): number => {
    if (o.sort === 'name') return serviceName(a).localeCompare(serviceName(b));
    if (o.sort === 'sellers') return sellersOf(b).length - sellersOf(a).length || serviceName(a).localeCompare(serviceName(b));
    const pa = BigInt(a.priceMin);
    const pb = BigInt(b.priceMin);
    return pa < pb ? -1 : pa > pb ? 1 : serviceName(a).localeCompare(serviceName(b));
  };
  const models = keep.filter((s) => !isKnowledge(s)).sort(by);
  const knowledge = keep.filter(isKnowledge).sort(by);
  return { models, knowledge, sellerCount: new Set(keep.flatMap(sellersOf)).size };
}

/** A budget at its soft ceiling takes no more calls this epoch: the node holds back the last part of each. */
export const atCeiling = (b: Budget): boolean => BigInt(b.used) + BigInt(b.held) >= BigInt(b.softCeiling);
