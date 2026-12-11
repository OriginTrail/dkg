// Operate › Wallets: every wallet of the node with its roles, its TRAC and
// ETH, what that lets it pay for, and how to add more. The node has no fixed
// wallet for gas or for offers: it sends each landing, offer and extension
// from an operational wallet that has the funds. A buyer wallet that is also
// an operational wallet is warned about: landings and offers can spend what
// the plan needs, and the other way round.
import React from 'react';
import { Card } from '../../../components/ds/Card.js';
import { Note } from '../../../components/ds/Note.js';
import { Badge } from '../../../components/ds/Badge.js';
import { copy, type CopyKey } from '../../copy.generated.js';
import { pendingApi } from '../../api/pending-client.js';
import type { NodeWallet, WalletRole } from '../../api/pending-types.js';
import { fmtHex, fmtTrac } from '../../amounts.js';
import { ErrorCard, useLoad } from '../../shared.js';
import { useMarketplaceNav } from '../../navigation.js';
import { ItemRow, type ItemTone as Tone } from '../../../components/ds/ItemRow.js';
import { CopyButton } from '../../parts/CopyButton.js';

const ROLE_KEY: Record<WalletRole, CopyKey> = {
  operational: 'wallets.role.operational', buyer: 'wallets.role.buyer', admin: 'wallets.role.admin', publisher: 'wallets.role.publisher',
};

/** What a wallet can pay for of its jobs, and the reason when it falls short. */
function verdict(w: NodeWallet, offerCost: bigint, perEpoch: bigint | null): { tone: Tone; key: CopyKey; vars: Record<string, string | number> } {
  const trac = BigInt(w.trac);
  const eth = BigInt(w.eth);
  if (w.roles.includes('operational') && eth === 0n) return { tone: 'danger', key: 'wallets.operational.empty', vars: {} };
  if (w.roles.includes('buyer') && perEpoch && trac < perEpoch) return { tone: 'warning', key: 'wallets.buyer.short', vars: { cost: fmtTrac(perEpoch) } };
  if (w.roles.includes('operational')) {
    return trac >= offerCost && offerCost > 0n
      ? { tone: 'success', key: 'wallets.operational.ok', vars: { n: (trac / offerCost).toString() } }
      : { tone: 'success', key: 'wallets.operational.gasonly', vars: { cost: fmtTrac(offerCost) } };
  }
  if (w.roles.includes('buyer')) return { tone: 'success', key: perEpoch ? 'wallets.buyer.ok' : 'wallets.buyer.idle', vars: { n: perEpoch && perEpoch > 0n ? (trac / perEpoch).toString() : '0' } };
  if (w.roles.includes('publisher')) return { tone: 'neutral', key: 'wallets.publisher.ok', vars: {} };
  return { tone: 'success', key: 'wallets.admin.ok', vars: {} };
}

export function WalletsPanel(): React.ReactElement {
  const w = useLoad(() => pendingApi.wallets());
  const r = useLoad(() => pendingApi.readiness());
  const s = useLoad(() => pendingApi.schedule());
  const go = useMarketplaceNav();
  if (w.err && !w.data) return <Card><ErrorCard err={w.err} onRetry={w.reload} /></Card>;
  if (!w.data) return <Card className="mkt-muted" data-copy="state.loading">{copy('state.loading')}</Card>;
  const offerCost = BigInt(r.data?.offerCost ?? '0');
  const each = s.data?.steps.find((x) => x.state === 'scheduled')?.each;
  const perEpoch = each ? BigInt(each) : null;
  const shared = w.data.wallets.find((x) => x.roles.includes('buyer') && x.roles.includes('operational'));
  // An offer is paid from one operational wallet that holds both its TRAC and gas: none may.
  const operational = w.data.wallets.filter((x) => x.roles.includes('operational'));
  const offersBlocked = offerCost > 0n && operational.length > 0 && !operational.some((x) => BigInt(x.eth) > 0n && BigInt(x.trac) >= offerCost);
  return (
    <Card data-testid="mkt-wallets">
      <h2 data-copy="op.wallets">{copy('op.wallets')}</h2>
      <p className="mkt-muted mkt-xs" data-copy="wallets.intro">{copy('wallets.intro')}</p>
      {shared && (
        <Note role="note" data-testid="mkt-wallets-shared" data-copy="wallets.shared">{copy('wallets.shared', { wallet: fmtHex(shared.address) })}</Note>
      )}
      {offersBlocked && (
        <Note role="note" data-testid="mkt-wallets-offers" data-copy="wallets.offers.none">{copy('wallets.offers.none', { cost: fmtTrac(offerCost) })}</Note>
      )}
      {w.data.wallets.map((x) => {
        const v = verdict(x, offerCost, perEpoch);
        return (
          <ItemRow key={x.address} tone={v.tone} testId={`mkt-wallet-${x.address}`} state={v.tone}
            title={<span className="mkt-mono" title={x.address}>{fmtHex(x.address)}</span>}
            status={x.roles.map((role) => <Badge key={role} tone="neutral" data-copy={ROLE_KEY[role]}>{copy(ROLE_KEY[role])}</Badge>)}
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
    </Card>
  );
}
