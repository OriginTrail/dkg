// Browse: the services this node can call, priced for this epoch. Services
// first, with search, three filters and a sort; models and knowledge (saved
// queries and Graph Computer programs, paid per call from the query budget)
// in sections of their own; then the sellers, with stake, operator fee and
// what each landed last epoch. A service's page has a row per seller, a
// seller's page what it offers and served; both lead to the Playground.
// "Add to plan" hands the service to Plans, which saves it from the next epoch.
import React, { useMemo, useState } from 'react';
import { Breadcrumbs } from '../../components/ds/Breadcrumbs.js';
import { RefreshCw } from 'lucide-react';
import { copy, type CopyKey } from '../copy.generated.js';
import { isMarketplaceAbsent, isMarketplaceOff, marketplaceApi } from '../api/client.js';
import { pendingApi } from '../api/pending-client.js';
import type { Service } from '../api/types.js';
import { ErrorCard, MarketplacePage, OffCard, useLoad } from '../shared.js';
import { SubTabs } from '../parts/SubTabs.js';
import { useSubpages } from '../subpages.js';
import { useMarketplaceDraftStore } from '../draftStore.js';
import { Playground } from './Playground.js';
import { MARKETPLACE_PAGES } from '../tabs.js';
import { serviceName, sellerLabel, useAddToPlan } from './browse/bits.js';
import { FILTERS, listing, sellerMatches, sellerRows, sellersOf, type Filter, type Sort } from './browse/listing.js';
import { ServiceCard } from './browse/ServiceCard.js';
import { SellersTable } from './browse/SellersTable.js';
import { ServicePage } from './browse/ServicePage.js';
import { SellerPage } from './browse/SellerPage.js';

// Kept where the gallery and other pages import them from.
export { PriceLine, ProvBadge, SellerChip } from './browse/bits.js';

const TABS = [
  { id: 'services', key: 'browse.tab.services' },
  { id: 'playground', key: 'nav.playground' },
] as const;

const SORTS: ReadonlyArray<{ id: Sort; key: CopyKey }> = [
  { id: 'price', key: 'browse.sort.price' },
  { id: 'name', key: 'browse.sort.name' },
  { id: 'sellers', key: 'browse.sort.sellers' },
];

const servicesText = (n: number) => (n === 1 ? copy('browse.services.one') : copy('browse.services.many', { n }));
const sellerCount = (list: Service[]) => new Set(list.flatMap(sellersOf)).size;

export function MarketplaceView(): React.ReactElement {
  const sub = useSubpages((s) => s.browse);
  const open = useSubpages((s) => s.open);
  const cat = useLoad(() => marketplaceApi.catalog());
  const subs = useLoad(() => marketplaceApi.subscriptions());
  const plan = useLoad(() => marketplaceApi.plan());
  const summaries = useLoad(() => pendingApi.sellers());
  const [selected, setSelected] = useState<string | null>(null);
  const [seller, setSeller] = useState<number | null>(null);
  const [q, setQ] = useState('');
  const [filter, setFilter] = useState<Filter>('all');
  const [sort, setSort] = useState<Sort>('price');
  const addToPlan = useAddToPlan();
  const askPlayground = useMarketplaceDraftStore((s) => s.askPlayground);
  const catalog = cat.data;

  const budgets = useMemo(() => subs.data?.subscriptions.find((s) => s.epoch === catalog?.epoch)?.budgets ?? [], [subs.data, catalog]);
  const onPlan = useMemo(() => new Set((plan.data?.services ?? []).map((s) => s.serviceId)), [plan.data]);
  const rows = useMemo(() => (catalog ? sellerRows(catalog, summaries.data?.sellers ?? null) : []), [catalog, summaries.data]);
  const names = useMemo(() => new Map(rows.map((r) => [r.identityId, r.name])), [rows]);
  const list = useMemo(() => (catalog ? listing(catalog, { q, filter, sort, onPlan, names }) : null), [catalog, q, filter, sort, onPlan, names]);

  if (isMarketplaceOff(cat.err)) return <MarketplacePage page="browse" state="off"><OffCard /></MarketplacePage>;
  if (isMarketplaceAbsent(cat.err)) return <MarketplacePage page="browse" state="absent"><OffCard absent /></MarketplacePage>;
  if (cat.err && !catalog) {
    return (
      <MarketplacePage page="browse" state="error" clock="clock.note.browse">
        <div className="ds-card mkt-card">
          <div data-copy="catalog.error">{copy('catalog.error')}</div>
          <ErrorCard err={cat.err} onRetry={cat.reload} />
        </div>
      </MarketplacePage>
    );
  }
  if (!catalog || !list) return <MarketplacePage page="browse" state="loading" clock="clock.note.browse"><div className="ds-card mkt-card mkt-muted" data-copy="state.loading">{copy('state.loading')}</div></MarketplacePage>;

  const budgetOf = (id: string) => budgets.find((b) => b.serviceId === id);
  const toList = () => { setSelected(null); setSeller(null); };
  const tryIt = (serviceId: string, from?: number) => { askPlayground({ serviceId, ...(from !== undefined ? { seller: from } : {}) }); toList(); open('browse', 'playground'); };
  const openService = (id: string) => { setSeller(null); setSelected(id); };

  if (seller !== null) {
    const row = rows.find((r) => r.identityId === seller);
    return (
      <MarketplacePage page="browse" state="seller" clock="clock.note.browse">
        <div data-testid="mkt-crumbs" data-copy="_data"><Breadcrumbs items={[{ label: MARKETPLACE_PAGES.browse.label, onClick: toList }, { label: copy('browse.crumb.sellers'), onClick: toList }, { label: sellerLabel(seller, row?.name) }]} /></div>
        <SellerPage identityId={seller} summary={row?.summary ?? null} catalog={catalog} onService={openService} />
      </MarketplacePage>
    );
  }
  const service = selected ? catalog.services.find((s) => s.serviceId === selected) : undefined;
  if (service) {
    return (
      <MarketplacePage page="browse" state="service" clock="clock.note.browse">
        <div data-testid="mkt-crumbs" data-copy="_data"><Breadcrumbs items={[{ label: MARKETPLACE_PAGES.browse.label, onClick: toList }, { label: copy('browse.crumb.services'), onClick: toList }, { label: serviceName(service) }]} /></div>
        <ServicePage service={service} catalog={catalog} budget={budgetOf(service.serviceId)} onPlan={onPlan.has(service.serviceId)}
          onSeller={setSeller} onAdd={() => addToPlan(service.serviceId)} onTry={(from) => tryIt(service.serviceId, from)} />
      </MarketplacePage>
    );
  }

  const card = (s: Service) => (
    <ServiceCard key={s.serviceId} service={s} fx={catalog.fx} budget={budgetOf(s.serviceId)} onPlan={onPlan.has(s.serviceId)}
      onOpen={() => openService(s.serviceId)} onAdd={() => addToPlan(s.serviceId)} />
  );
  const anyKnowledge = catalog.services.some((s) => !!s.call || s.unit === 'call');
  const shownSellers = rows.filter((r) => sellerMatches(r, q.trim()));

  return (
    <MarketplacePage page="browse" state="ok" clock="clock.note.browse">
      <SubTabs tabs={TABS} value={sub} onChange={(t) => open('browse', t)} label="browse.tabs" testId="mkt-browse-tabs" />
      {sub === 'playground' ? <Playground catalog={catalog} names={names} /> : (
        <>
          <div className="mkt-toolbar" data-testid="mkt-browse-toolbar">
            <input className="ds-input mkt-input mkt-search" type="search" value={q} onChange={(e) => setQ(e.target.value)} data-testid="mkt-browse-search"
              placeholder={copy('browse.search')} aria-label={copy('browse.search')} />
            <span className="mkt-fchips mkt-wrap" role="group" aria-label={copy('browse.filters')}>
              {FILTERS.map((f) => (
                <button key={f.id} type="button" className={filter === f.id ? 'ds-filter active' : 'ds-filter'} aria-pressed={filter === f.id}
                  data-testid={`mkt-filter-${f.id}`} data-copy={f.key} onClick={() => setFilter(f.id)}>{copy(f.key)}</button>
              ))}
            </span>
            <select className="ds-input mkt-sort" value={sort} onChange={(e) => setSort(e.target.value as Sort)} aria-label={copy('browse.sort')} data-testid="mkt-browse-sort">
              {SORTS.map((s) => <option key={s.id} value={s.id}>{copy(s.key)}</option>)}
            </select>
            <button type="button" className="ds-btn ds-ghost" data-testid="mkt-catalog-retry" data-copy="browse.refresh" onClick={() => { cat.reload(); summaries.reload(); subs.reload(); }}
              disabled={cat.loading} title={cat.loading ? copy('catalog.refreshing') : undefined}>
              <RefreshCw size={14} aria-hidden="true" />{cat.loading ? copy('catalog.refreshing') : copy('browse.refresh')}
            </button>
          </div>
          {cat.err ? <ErrorCard err={cat.err} onRetry={cat.reload} /> : null}
          {catalog.services.length === 0 && (
            <div className="ds-card mkt-card mkt-muted" data-testid="mkt-catalog-empty"><span data-copy="catalog.empty.offers">{copy('catalog.empty.offers')}</span></div>
          )}

          <section className="mkt-section" data-testid="mkt-models" aria-labelledby="mkt-models-h">
            <div className="mkt-sectionhead">
              <h2 id="mkt-models-h" data-copy="nav.models">{copy('nav.models')}</h2>
              <span className="mkt-muted mkt-sm" data-copy="browse.count">{copy('browse.count', { services: servicesText(list.models.length), sellers: copy(sellerCount(list.models) === 1 ? 'sellers.one' : 'sellers.many', { n: sellerCount(list.models) }) })}</span>
            </div>
            {list.models.length > 0
              ? <div className="mkt-grid">{list.models.map(card)}</div>
              : catalog.services.length > 0 && <div className="mkt-muted mkt-sm" data-copy="browse.nomatch">{copy('browse.nomatch')}</div>}
          </section>

          <section className="mkt-section" data-testid="mkt-knowledge" aria-labelledby="mkt-knowledge-h">
            <div className="mkt-sectionhead">
              <h2 id="mkt-knowledge-h" data-copy="browse.knowledge">{copy('browse.knowledge')}</h2>
              <span className="mkt-muted mkt-sm" data-copy="browse.knowledge.sub">{copy('browse.knowledge.sub')}</span>
            </div>
            {!anyKnowledge && (
              <div className="ds-card mkt-card" data-testid="mkt-knowledge-none">
                <strong data-copy="browse.knowledge.none">{copy('browse.knowledge.none')}</strong>
                <span className="mkt-muted mkt-sm" data-copy="browse.knowledge.none.body">{copy('browse.knowledge.none.body')}</span>
              </div>
            )}
            {anyKnowledge && (list.knowledge.length > 0
              ? <div className="mkt-grid">{list.knowledge.map(card)}</div>
              : <div className="mkt-muted mkt-sm" data-copy="browse.nomatch">{copy('browse.nomatch')}</div>)}
            {anyKnowledge && <p className="mkt-muted mkt-xs" data-copy="browse.knowledge.note">{copy('browse.knowledge.note')}</p>}
          </section>

          <section className="mkt-section" aria-labelledby="mkt-sellers-h">
            <div className="mkt-sectionhead">
              <h2 id="mkt-sellers-h" data-copy="browse.sellers">{copy('browse.sellers')}</h2>
              <span className="mkt-muted mkt-sm" data-copy="browse.sellers.sub">{copy('browse.sellers.sub')}</span>
            </div>
            <SellersTable rows={shownSellers} epoch={catalog.epoch} partial={!summaries.data} onOpen={setSeller}
              servicesOf={(id) => catalog.services.filter((s) => s.offers.some((o) => o.seller === id)).length} />
          </section>
        </>
      )}
    </MarketplacePage>
  );
}

