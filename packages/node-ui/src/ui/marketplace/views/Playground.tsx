// The Playground: calls to a service this epoch's subscription funds,
// through the node's gateway, with the page's own access key (pageKey.ts).
// A model is a chat, with a system prompt and a Stop button; a knowledge
// service (a saved query or a program) takes its inputs and answers rows. On
// a node that takes it (PENDING_FIELDS), a call can name its seller
// (marketplace.seller, on chat and calls alike); otherwise the node's router
// picks one, and a line under each answer gives its own reasons for that
// seller and for the others. Under each answer, what
// it cost; at the soft ceiling, the fork inline: top up, or wait for the next
// epoch.
import React, { useEffect, useRef, useState } from 'react';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { copy } from '../copy.generated.js';
import { isMarketplaceError, marketplaceApi, marketplaceGateway, needsNodeAdmin, nodeTakes, type ChatRequest } from '../api/client.js';
import type { Budget, CatalogAnswer, Served } from '../api/types.js';
import type { RouteStep } from '../api/pending-types.js';
import { fmtCount, fmtTrac, pctOf } from '../amounts.js';
import { AdminCard, ErrorCard, relAt, sellerName, useLoad } from '../shared.js';
import { useMarketplaceNav } from '../navigation.js';
import { useMarketplaceDraftStore } from '../draftStore.js';
import { priceText } from '../parts/price.js';
import { isKnowledge, sellerLabel, serviceName, unitOf } from './browse/bits.js';
import { callWithPageKey, currentPageKey, sendErrorOf, spendPlaygroundKey, type SendError } from './playground/pageKey.js';
import { ErrorBubble, RouteLine } from './playground/Lines.js';
import { CallPanel, type CallRun } from './playground/CallPanel.js';

export { PLAYGROUND_KEY_STORAGE, forgetPlaygroundKey } from './playground/pageKey.js';

/**
 * A turn of the chat. A user turn that got no answer (refused, cut short by a
 * fork, stopped, or of unknown outcome) stays on show with what came of it,
 * but no later request carries it: one the gateway refused would be refused
 * again with it.
 */
interface Msg { id: number; role: 'user' | 'assistant'; content: string; served?: Served & { route?: RouteStep[] }; error?: SendError; unanswered?: boolean }
type Fork = { kind: 'ceiling'; serviceId: string; nextEpochAt: number | null } | { kind: 'fund'; serviceId: string } | { kind: 'ending'; seconds: number | null };

/** What a budget has for calls: its value left, less what the node holds. */
const freeOf = (b: Budget): bigint => { const f = BigInt(b.left) - BigInt(b.held); return f > 0n ? f : 0n; };

/** A call stopped from the page: whether the seller answered, and charged, is not known. */
const STOPPED: SendError = { copyKey: 'play.stopped', code: 'Stopped', outcome: 'unknown', retryAfter: null };

export function Playground({ catalog, names = new Map() }: { catalog: CatalogAnswer; names?: ReadonlyMap<number, string | null> }): React.ReactElement {
  const subs = useLoad(() => marketplaceApi.subscriptions(catalog.epoch));
  const current = subs.data?.subscriptions.find((s) => s.epoch === catalog.epoch) ?? null;
  const budgets = current?.budgets ?? [];
  const [serviceId, setServiceId] = useState<string>('');
  const [pin, setPin] = useState<number | null>(null);
  const [system, setSystem] = useState('');
  const [systemOpen, setSystemOpen] = useState(false);
  const [input, setInput] = useState('');
  const [msgs, setMsgs] = useState<Msg[]>([]);
  const [runs, setRuns] = useState<CallRun[]>([]);
  const turns = useRef(0);
  const stop = useRef<AbortController | null>(null);
  const [fork, setFork] = useState<Fork | null>(null);
  const [busy, setBusy] = useState(false);
  const [keyErr, setKeyErr] = useState<unknown>(null);
  const [keyId, setKeyId] = useState<string | null>(currentPageKey()?.keyId ?? null);
  const [keySpent, setKeySpent] = useState(currentPageKey()?.spent ?? false);
  const [left, setLeft] = useState<Record<string, string>>({});
  const askPlans = useMarketplaceDraftStore((s) => s.askPlans);
  const takePlay = useMarketplaceDraftStore((s) => s.takePlay);
  const go = useMarketplaceNav();
  const svcOf = (id: string) => catalog.services.find((s) => s.serviceId === id);
  const label = (id: string) => serviceName(svcOf(id), id);

  // A node that does not take the seller to call yet sends every call to the seller its router picks.
  const sellerChoice = nodeTakes('callSeller');
  // A service or seller page asked for a call: open on that service, from that seller where the node takes it.
  useEffect(() => {
    const ask = takePlay();
    if (ask) { setServiceId(ask.serviceId); setPin(sellerChoice ? ask.seller ?? null : null); }
  }, [takePlay, sellerChoice]);

  const selected = budgets.find((b) => b.serviceId === serviceId) ?? budgets.find((b) => freeOf(b) > 0n) ?? budgets[0];
  const asked = serviceId && !budgets.some((b) => b.serviceId === serviceId) ? serviceId : null;
  const svc = selected ? svcOf(selected.serviceId) : undefined;
  const knowledge = svc ? isKnowledge(svc) : false;
  const offers = [...(svc?.offers ?? [])].sort((a, b) => (BigInt(a.pricePerUnit) < BigInt(b.pricePerUnit) ? -1 : 1));
  const pctLeftOf = (b: Budget) => Math.round(pctOf(left[b.serviceId] ?? freeOf(b), b.value));
  const sendDisabledKey = !selected ? 'play.nosub' : !input.trim() ? 'play.empty.input' : null;
  const choose = (id: string) => { setServiceId(id); setPin(null); setFork(null); };

  /** The subscription's value as the node shows it now: a spent key is made again from it, as a top-up may have come since. */
  const valueNow = async (): Promise<string> => {
    if (!current) return '0';
    if (!currentPageKey()?.spent) return current.value;
    const v = (await marketplaceApi.subscriptions(catalog.epoch)).subscriptions.find((s) => s.epoch === catalog.epoch)?.value ?? current.value;
    subs.reload();
    return v;
  };
  const onKey = (k: string) => { setKeyId(k); setKeySpent(false); };

  /** What a failed call leaves: the fork (top up, fund, wait), or a line in plain words; null when the fork says it. */
  const failure = (err: unknown, called: boolean, id: string): SendError | null => {
    if (isMarketplaceError(err) && err.code === 'soft_ceiling') {
      setFork({ kind: 'ceiling', serviceId: id, nextEpochAt: err.extra.fork?.nextEpochAt ?? err.extra.nextEpochAt ?? null });
      if (err.extra.left !== undefined) setLeft((l) => ({ ...l, [id]: err.extra.left! }));
    } else if (isMarketplaceError(err) && err.code === 'no_subscription') {
      setFork({ kind: 'fund', serviceId: id });
    } else if (isMarketplaceError(err) && err.code === 'epoch_ending') {
      setFork({ kind: 'ending', seconds: err.retryAfter });
    }
    if (isMarketplaceError(err) && err.code === 'key_budget') {
      // The playground key's own budget ran out: the next call makes a new key, from the subscription as the node shows it then.
      spendPlaygroundKey();
      setKeySpent(true);
    }
    if (isMarketplaceError(err) && ['soft_ceiling', 'no_subscription', 'epoch_ending'].includes(err.code)) return null;
    return sendErrorOf(err, called);
  };

  const send = async () => {
    if (sendDisabledKey || busy || !selected || !current) return;
    const content = input.trim();
    // Only answered turns go out again: the answers, and the prompts they answered.
    const history = msgs.filter((m) => !m.error && !m.unanswered).map((m) => ({ role: m.role, content: m.content }));
    const request: ChatRequest = {
      model: selected.serviceId,
      messages: [...(system.trim() ? [{ role: 'system' as const, content: system.trim() }] : []), ...history, { role: 'user', content }],
      ...(pin !== null ? { marketplace: { seller: pin } } : {}),
    };
    setBusy(true); setFork(null); setKeyErr(null);
    const turn = ++turns.current;
    const unanswered = (m: Msg[]) => m.map((x) => (x.id === turn ? { ...x, unanswered: true } : x));
    setMsgs((m) => [...m, { id: turn, role: 'user', content }]);
    setInput('');
    const controller = new AbortController();
    stop.current = controller;
    // Whether a call has gone to the gateway whose outcome a failure would leave open: until one has, nothing can be charged.
    const track = { called: false };
    try {
      const answer = await callWithPageKey(valueNow, (secret) => marketplaceGateway.chat(secret, request, controller.signal), onKey, track);
      const served = answer.marketplace;
      setLeft((l) => ({ ...l, [served.serviceId]: served.budgetLeft }));
      setMsgs((m) => [...m, { id: ++turns.current, role: 'assistant', content: answer.choices[0]?.message.content ?? '', served }]);
    } catch (err) {
      if (needsNodeAdmin(err)) { setKeyErr(err); setMsgs((m) => m.filter((x) => x.id !== turn)); setInput(content); return; }
      setMsgs(unanswered);
      const e = controller.signal.aborted ? (track.called ? STOPPED : null) : failure(err, track.called, selected.serviceId);
      if (e) setMsgs((m) => [...m, { id: ++turns.current, role: 'assistant', content: '', error: e }]);
    } finally {
      stop.current = null;
      setBusy(false);
    }
  };

  const runCall = async (inputs: unknown) => {
    if (busy || !selected || !current) return;
    setBusy(true); setFork(null); setKeyErr(null);
    const id = ++turns.current;
    setRuns((r) => [...r, { id, inputs }]);
    const controller = new AbortController();
    stop.current = controller;
    const track = { called: false };
    const request = { service: selected.serviceId, inputs, ...(pin !== null ? { marketplace: { seller: pin } } : {}) };
    try {
      const answer = await callWithPageKey(valueNow, (secret) => marketplaceGateway.runCall(secret, request, controller.signal), onKey, track);
      setLeft((l) => ({ ...l, [answer.marketplace.serviceId]: answer.marketplace.budgetLeft }));
      setRuns((r) => r.map((x) => (x.id === id ? { ...x, answer } : x)));
    } catch (err) {
      if (needsNodeAdmin(err)) { setKeyErr(err); setRuns((r) => r.filter((x) => x.id !== id)); return; }
      const e = controller.signal.aborted ? (track.called ? STOPPED : null) : failure(err, track.called, selected.serviceId);
      setRuns((r) => (e ? r.map((x) => (x.id === id ? { ...x, error: e } : x)) : r.filter((x) => x.id !== id)));
    } finally {
      stop.current = null;
      setBusy(false);
    }
  };

  const fund = () => { askPlans({ kind: 'compose' }); go('plans'); };
  const topUp = (id: string) => { askPlans({ kind: 'top-up', serviceId: id }); go('plans'); };
  const addToPlan = (id: string) => { askPlans({ kind: 'compose', serviceId: id }); go('plans', 'epoch'); };

  if (subs.err && !subs.data) return <div className="ds-card mkt-card" data-testid="mkt-playground" data-state="error"><ErrorCard err={subs.err} onRetry={subs.reload} /></div>;
  if (!subs.data) return <div className="ds-card mkt-card mkt-muted" data-testid="mkt-playground" data-state="loading" data-copy="state.loading">{copy('state.loading')}</div>;
  if (!current || budgets.length === 0) {
    return (
      <div className="ds-card mkt-card" data-testid="mkt-playground" data-state="no-plan">
        <div data-copy="play.nosub">{copy('play.nosub')}</div>
        <div className="mkt-fork">
          <button type="button" className="ds-btn ds-primary" data-testid="mkt-play-fund" data-copy="play.fund.cta" onClick={fund}>{copy('play.fund.cta')}</button>
        </div>
      </div>
    );
  }
  if (keyErr) return <div data-testid="mkt-playground" data-state="admin"><AdminCard what="admin.playground" /></div>;

  const others = budgets.filter((b) => b.serviceId !== selected?.serviceId && freeOf(b) > 0n);
  const switchChips = others.length > 0 ? (
    <>
      <span className="mkt-sec mkt-sm" data-copy="play.fork.switch">{copy('play.fork.switch')}</span>
      {others.map((b) => (
        <button type="button" key={b.serviceId} className="ds-btn ds-sm" data-testid={`mkt-fork-switch-${b.serviceId}`} data-copy="play.remaining"
          onClick={() => choose(b.serviceId)}>{copy('play.remaining', { model: label(b.serviceId), pct: pctLeftOf(b) })}</button>
      ))}
    </>
  ) : null;

  const forks = (
    <>
      {fork?.kind === 'ceiling' && (
        <div className="mkt-forkinline" data-testid="mkt-fork-ceiling">
          <strong data-copy="play.fork.ceiling">{copy('play.fork.ceiling')}</strong>
          <div className="mkt-fork">
            <button type="button" className="ds-btn ds-primary" data-testid="mkt-fork-topup" data-copy="fork.topup" onClick={() => topUp(fork.serviceId)}>{copy('fork.topup')}</button>
            {fork.nextEpochAt != null && <span className="mkt-sec mkt-sm" data-copy="play.fork.wait">{copy('play.fork.wait', { t: relAt(fork.nextEpochAt) })}</span>}
            {switchChips}
          </div>
        </div>
      )}
      {fork?.kind === 'fund' && (
        <div className="mkt-forkinline" data-testid="mkt-fork-fund">
          <strong data-copy="play.fork.fund">{copy('play.fork.fund')}</strong>
          <div className="mkt-fork">
            <button type="button" className="ds-btn ds-primary" data-copy="play.fund.cta" onClick={fund}>{copy('play.fund.cta')}</button>
            {switchChips}
          </div>
        </div>
      )}
      {fork?.kind === 'ending' && (
        <div className="mkt-forkinline" data-testid="mkt-fork-ending">
          <strong data-copy="play.fork.ending">{copy('play.fork.ending', { n: fork.seconds ?? '—' })}</strong>
        </div>
      )}
    </>
  );

  return (
    <div className="ds-card mkt-card" data-testid="mkt-playground" data-mode={knowledge ? 'call' : 'chat'}>
      <div className="mkt-mhead">
        <span className="mkt-sec mkt-sm" data-copy="play.epoch">{copy('play.epoch', { n: current.epoch, t: relAt(current.endsAt) })}</span>
      </div>
      {asked && (
        <div className="mkt-forkinline" data-testid="mkt-play-unfunded">
          <strong data-copy="play.unfunded">{copy('play.unfunded', { name: label(asked) })}</strong>
          <div className="mkt-fork">
            <button type="button" className="ds-btn ds-primary" data-testid="mkt-play-add" data-copy="catalog.add" onClick={() => addToPlan(asked)}>{copy('catalog.add')}</button>
          </div>
        </div>
      )}
      <div className="mkt-fchips mkt-wrap" role="radiogroup" aria-label={copy('play.service')} data-testid="mkt-offering-chips">
        {budgets.map((b) => {
          const on = selected?.serviceId === b.serviceId;
          return (
            <button type="button" key={b.serviceId} role="radio" aria-checked={on} className={on ? 'ds-filter active' : 'ds-filter'} data-copy="play.remaining" data-testid={`mkt-chip-${b.serviceId}`}
              onClick={() => choose(b.serviceId)}>
              {copy('play.remaining', { model: label(b.serviceId), pct: pctLeftOf(b) })}
            </button>
          );
        })}
      </div>
      <div className="mkt-fork mkt-playopts">
        <label className="mkt-fork mkt-sm">
          <span className="mkt-sec" data-copy="play.seller">{copy('play.seller')}</span>
          <select className="ds-input ds-sm" value={pin === null ? '' : String(pin)} disabled={!sellerChoice} onChange={(e) => setPin(e.target.value ? Number(e.target.value) : null)} data-testid="mkt-play-seller">
            <option value="">{copy('play.seller.any')}</option>
            {offers.map((o) => (
              <option key={o.seller} value={String(o.seller)} disabled={o.available === false}>
                {copy('play.seller.one', { seller: sellerLabel(o.seller, names.get(o.seller)), price: priceText(o.pricePerUnit, unitOf(svc!)) })}
              </option>
            ))}
          </select>
        </label>
        {!sellerChoice && <span className="mkt-muted mkt-xs" data-testid="mkt-play-seller-newer" data-copy="play.seller.newer">{copy('play.seller.newer')}</span>}
        {!knowledge && (
          <button type="button" className="ds-btn ds-ghost ds-sm" aria-expanded={systemOpen} data-testid="mkt-play-system-open" data-copy="play.system"
            onClick={() => setSystemOpen((o) => !o)}>{systemOpen ? <ChevronDown size={12} aria-hidden="true" /> : <ChevronRight size={12} aria-hidden="true" />}{copy(system.trim() ? 'play.system.set' : 'play.system')}</button>
        )}
      </div>
      {!knowledge && systemOpen && (
        <label className="mkt-field mkt-field--stack">
          <span className="mkt-sec mkt-sm" data-copy="play.system.label">{copy('play.system.label')}</span>
          <textarea className="ds-input mkt-input" rows={3} value={system} onChange={(e) => setSystem(e.target.value)} data-testid="mkt-play-system" placeholder={copy('play.system.placeholder')} />
        </label>
      )}
      {knowledge && svc ? (
        <>
          <CallPanel key={svc.serviceId} service={svc} fx={catalog.fx} busy={busy} runs={runs} names={names}
            onRun={(inputs) => { void runCall(inputs); }} onStop={() => stop.current?.abort()} />
          {forks}
        </>
      ) : (
        <>
          <div className="mkt-chat">
            {msgs.length === 0 && <div className="mkt-muted mkt-xs" data-copy="play.empty.chat">{copy('play.empty.chat')}</div>}
            {msgs.map((m) => (
              <div key={m.id}>
                {m.error ? <ErrorBubble error={m.error} /> : (
                  <>
                    <div className={`mkt-bubble ${m.role}`} data-copy="_data" data-unanswered={m.unanswered ? 'true' : undefined}>{m.content}</div>
                    {m.served && (
                      <>
                        <div className="mkt-muted mkt-xs" data-copy="play.servedby" data-testid="mkt-served">
                          {copy('play.servedby', { seller: sellerName(m.served.seller), units: fmtCount(m.served.units), trac: fmtTrac(m.served.value), left: fmtTrac(m.served.budgetLeft) })}
                        </div>
                        <RouteLine route={m.served.route} unit="token" names={names} />
                      </>
                    )}
                  </>
                )}
              </div>
            ))}
            {forks}
          </div>
          <div className="mkt-inputrow">
            <input className="ds-input mkt-input" value={input} onChange={(e) => setInput(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') void send(); }} data-testid="mkt-play-input"
              aria-label={copy('play.composer')} placeholder={copy('play.composer')} />
            {busy
              ? <button type="button" className="ds-btn" data-testid="mkt-play-stop" data-copy="play.stop" onClick={() => stop.current?.abort()}>{copy('play.stop')}</button>
              : (
                <button type="button" className="ds-btn ds-primary" data-testid="mkt-play-send" data-copy="ctl.send" disabled={!!sendDisabledKey}
                  title={sendDisabledKey ? copy(sendDisabledKey) : undefined} onClick={() => { void send(); }}>
                  {copy('ctl.send')}
                </button>
              )}
          </div>
        </>
      )}
      <span className="mkt-muted mkt-xs" data-testid="mkt-play-key" data-copy={!keyId ? 'play.key.first' : keySpent ? 'play.key.spent' : 'play.key.note'}>
        {!keyId ? copy('play.key.first') : keySpent ? copy('play.key.spent', { key: keyId }) : copy('play.key.note', { key: keyId })}
      </span>
    </div>
  );
}
