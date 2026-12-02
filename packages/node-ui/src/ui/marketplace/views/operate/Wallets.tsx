// Operate › Wallets: every wallet of the node with its role, its TRAC and ETH,
// whether that is enough for its job, and how to add more. A buyer wallet that
// is also the publishing wallet is warned about: a renewal can spend what
// offers need, and the other way round.
import React from 'react';
import { Badge } from '../../../components/ds/Badge.js';
import { copy, type CopyKey } from '../../copy.generated.js';
import { pendingApi } from '../../api/pending-client.js';
import type { NodeWallet, WalletRole } from '../../api/pending-types.js';
import { fmtHex, fmtTrac } from '../../amounts.js';
import { ErrorCard, useLoad, useMarketplaceNav } from '../../shared.js';
import { ItemRow, type Tone } from '../../parts/Item.js';
import { CopyButton } from '../../parts/CopyButton.js';

const ROLE_KEY: Record<WalletRole, CopyKey> = {
  operational: 'wallets.role.operational', publishing: 'wallets.role.publishing', buyer: 'wallets.role.buyer', admin: 'wallets.role.admin',
};

/** Whether a wallet holds enough for each of its jobs, and the reason when it doesn't. */
function verdict(w: NodeWallet, offerCost: bigint, perEpoch: bigint | null): { tone: Tone; key: CopyKey; vars: Record<string, string | number> } {
  const trac = BigInt(w.trac);
  const eth = BigInt(w.eth);
  if (w.roles.includes('publishing') && trac < offerCost) return { tone: 'danger', key: 'wallets.publishing.short', vars: { cost: fmtTrac(offerCost) } };
  if (w.roles.includes('operational') && eth === 0n) return { tone: 'danger', key: 'wallets.operational.empty', vars: {} };
  if (w.roles.includes('buyer') && perEpoch && trac < perEpoch) return { tone: 'warning', key: 'wallets.buyer.short', vars: { cost: fmtTrac(perEpoch) } };
  if (w.roles.includes('operational')) return { tone: 'success', key: 'wallets.operational.ok', vars: {} };
  if (w.roles.includes('buyer')) return { tone: 'success', key: perEpoch ? 'wallets.buyer.ok' : 'wallets.buyer.idle', vars: { n: perEpoch && perEpoch > 0n ? (trac / perEpoch).toString() : '0' } };
  if (w.roles.includes('publishing')) return { tone: 'success', key: 'wallets.publishing.ok', vars: { n: offerCost > 0n ? (trac / offerCost).toString() : '0' } };
  return { tone: 'success', key: 'wallets.admin.ok', vars: {} };
}

export function WalletsPanel(): React.ReactElement {
  const w = useLoad(() => pendingApi.wallets());
  const r = useLoad(() => pendingApi.readiness());
  const s = useLoad(() => pendingApi.schedule());
  const go = useMarketplaceNav();
  if (w.err && !w.data) return <div className="ds-card mkt-card"><ErrorCard err={w.err} onRetry={w.reload} /></div>;
  if (!w.data) return <div className="ds-card mkt-card mkt-muted" data-copy="state.loading">{copy('state.loading')}</div>;
  const offerCost = BigInt(r.data?.publishing.offerCost ?? '0');
  const each = s.data?.steps.find((x) => x.state === 'scheduled')?.each;
  const perEpoch = each ? BigInt(each) : null;
  const shared = w.data.wallets.find((x) => x.roles.includes('buyer') && x.roles.includes('publishing'));
  return (
    <div className="ds-card mkt-card" data-testid="mkt-wallets">
      <h2 data-copy="op.wallets">{copy('op.wallets')}</h2>
      <p className="mkt-muted mkt-xs" data-copy="wallets.intro">{copy('wallets.intro')}</p>
      {shared && (
        <div className="mkt-notice" role="note" data-testid="mkt-wallets-shared" data-copy="wallets.shared">{copy('wallets.shared', { wallet: fmtHex(shared.address) })}</div>
      )}
      {w.data.wallets.map((x) => {
        const v = verdict(x, offerCost, perEpoch);
        return (
          <ItemRow key={x.address} tone={v.tone} testId={`mkt-wallet-${x.roles.join('-')}`} state={v.tone}
            title={<span className="mkt-mono" title={x.address}>{fmtHex(x.address)}</span>}
            status={x.roles.map((role) => <Badge key={role} tone="neutral" size="sm" data-copy={ROLE_KEY[role]}>{copy(ROLE_KEY[role])}</Badge>)}
            reason={<span data-copy={v.key}>{copy(v.key, v.vars)}</span>}
            actions={(
              <>
                <CopyButton value={x.address} testId={`mkt-wallet-copy-${x.address}`} />
                {x.roles.includes('buyer') && <button type="button" className="ds-btn" data-copy="ov.open.funding" onClick={() => go('plans', 'funding')}>{copy('ov.open.funding')}</button>}
              </>
            )}>
            <span className="mkt-sec mkt-xs" data-copy="wallets.balances">{copy('wallets.balances', { trac: fmtTrac(x.trac), eth: x.ethEther })}</span>
          </ItemRow>
        );
      })}
      <p className="mkt-muted mkt-xs" data-copy="wallets.fund">{copy('wallets.fund')}</p>
    </div>
  );
}
