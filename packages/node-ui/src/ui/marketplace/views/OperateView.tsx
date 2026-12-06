// Operate: selling. First what selling needs (the start-selling checklist,
// folded once the node sells), then the sub-pages: Services (with Add a
// service), Earnings, Landing and Wallets. An Edge node is told it can buy but
// not sell; a Core node that does not sell yet gets the checklist and the way
// to add its first service. A node without the checklist route is told that
// these need a newer node, unless it has no marketplace routes at all.
import React, { useState } from 'react';
import { copy } from '../copy.generated.js';
import { isMarketplaceAbsent, isMarketplaceOff, marketplaceApi } from '../api/client.js';
import { pendingApi } from '../api/pending-client.js';
import { ErrorCard, MarketplacePage, OffCard, useLoad } from '../shared.js';
import { rereadStatus, useMarketplaceStatus } from '../parts/status.js';
import { SubTabs } from '../parts/SubTabs.js';
import { useSubpages } from '../subpages.js';
import { StartSelling } from './operate/StartSelling.js';
import { ServicesPanel } from './operate/Services.js';
import { AddService } from './operate/AddService.js';
import { EarningsPanel } from './operate/Earnings.js';
import { LandingPanel } from './operate/Landing.js';
import { WalletsPanel } from './operate/Wallets.js';

const TABS = [
  { id: 'services', key: 'operate.tab.services' },
  { id: 'earnings', key: 'operate.tab.earnings' },
  { id: 'landing', key: 'operate.tab.landing' },
  { id: 'wallets', key: 'operate.tab.wallets' },
] as const;

/** Operate on a node without the start-selling checklist route: its seller status says whether it has the marketplace at all. */
function WithoutChecklist(): React.ReactElement {
  const seller = useLoad(() => marketplaceApi.sellerStatus());
  if (isMarketplaceAbsent(seller.err)) return <MarketplacePage page="operate" state="absent"><OffCard absent /></MarketplacePage>;
  if (isMarketplaceOff(seller.err)) return <MarketplacePage page="operate" state="inactive" clock="clock.note.operate"><OffCard selling testId="mkt-operate-inactive" /></MarketplacePage>;
  if (!seller.data && !seller.err) return <MarketplacePage page="operate" state="loading" clock="clock.note.operate"><div className="ds-card mkt-card mkt-muted" data-copy="state.loading">{copy('state.loading')}</div></MarketplacePage>;
  return (
    <MarketplacePage page="operate" state="older-node" clock="clock.note.operate">
      <div className="ds-card mkt-card mkt-muted" data-testid="mkt-operate-older" data-copy="operate.older">{copy('operate.older')}</div>
    </MarketplacePage>
  );
}

export function OperateView(): React.ReactElement {
  const { status } = useMarketplaceStatus();
  const ready = useLoad(() => pendingApi.readiness());
  const sub = useSubpages((s) => s.operate);
  const open = useSubpages((s) => s.open);
  const [addOpen, setAddOpen] = useState(false);
  const r = ready.data;

  if (isMarketplaceOff(ready.err)) return <MarketplacePage page="operate" state="inactive" clock="clock.note.operate"><OffCard selling testId="mkt-operate-inactive" /></MarketplacePage>;
  if (isMarketplaceAbsent(ready.err)) return <WithoutChecklist />;
  if (ready.err && !r) {
    return (
      <MarketplacePage page="operate" state="error" clock="clock.note.operate">
        <div className="ds-card mkt-card"><div data-copy="operate.error">{copy('operate.error')}</div><ErrorCard err={ready.err} onRetry={ready.reload} /></div>
      </MarketplacePage>
    );
  }
  if (!r) return <MarketplacePage page="operate" state="loading" clock="clock.note.operate"><div className="ds-card mkt-card mkt-muted" data-copy="state.loading">{copy('state.loading')}</div></MarketplacePage>;

  const startSelling = <StartSelling readiness={r} collapsible={r.selling} checking={ready.loading} onRecheck={ready.reload} onAdd={() => { setAddOpen(true); open('operate', 'services'); }} />;
  if (r.role === 'edge') return <MarketplacePage page="operate" state="edge" clock="clock.note.operate">{startSelling}</MarketplacePage>;
  if (!r.selling) {
    return (
      <MarketplacePage page="operate" state="not-selling" clock="clock.note.operate">
        {startSelling}
        {addOpen && <AddService status={status} onClose={() => setAddOpen(false)} onAdded={() => { setAddOpen(false); ready.reload(); rereadStatus(); }} />}
      </MarketplacePage>
    );
  }
  return (
    <MarketplacePage page="operate" state="active" clock="clock.note.operate">
      {startSelling}
      <SubTabs tabs={TABS} value={sub} onChange={(t) => open('operate', t)} label="operate.tabs" testId="mkt-operate-tabs" />
      {sub === 'services' && <ServicesPanel status={status} addOpen={addOpen} setAddOpen={setAddOpen} />}
      {sub === 'earnings' && <EarningsPanel stakingUrl={r.stakingUrl} />}
      {sub === 'landing' && <LandingPanel />}
      {sub === 'wallets' && <WalletsPanel />}
    </MarketplacePage>
  );
}
