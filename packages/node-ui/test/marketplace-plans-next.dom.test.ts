// @vitest-environment happy-dom
// Plans after testnet: what the renewal job will pay next and when it stops; a
// plan change that starts with the next epoch and pays for the running one only
// when chosen, saved from a named epoch on and never with PUT /plan; where the
// plan is paid from; the access this node gives and asked for; an account a
// browser wallet adds it to; and a statement per epoch.
import React, { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PlansView } from '../src/ui/marketplace/views/PlansView.js';
import { useSubpages } from '../src/ui/marketplace/subpages.js';
import { useMarketplaceDraftStore } from '../src/ui/marketplace/draftStore.js';
import { FIXTURE_IDS } from '../src/ui/marketplace/api/fixtures.js';
import { fixtureFetch } from '../src/ui/marketplace/api/fixture-node.js';
import { MISSING_COPY, byTestId, click, flush, render, type, unmountAll, useNode, waitForText } from './helpers/marketplace-render.js';
import { editedNode, waitUntil, type Json } from './helpers/marketplace-nodes.js';

const plans = () => React.createElement(PlansView);
const text = (c: HTMLElement, id: string) => byTestId(c, id)?.textContent ?? '';
const EDGE_LAB = `0x${'d1'.repeat(20)}`;
const AGENT_RUNNER = `0x${'d2'.repeat(20)}`;
const NEW_BUYER = `0x${'d3'.repeat(20)}`;
/** A request a buyer's node signed for `accountId`, as that node copies it; its digest and signature are placeholders. */
const signedRequest = (accountId: string, expiresAt = Math.floor(Date.now() / 1000) + 30 * 86_400) => ({
  terms: { accountId, buyer: NEW_BUYER, maxCostPerEpoch: '3000000000000000000', expiresAt, nonce: '4' },
  digest: `0x${'9a'.repeat(32)}`, buyerSignature: `0x${'9b'.repeat(65)}`,
});

describe('marketplace Plans › This epoch', () => {
  afterEach(async () => {
    await unmountAll();
    useSubpages.setState({ plans: 'epoch' });
    useMarketplaceDraftStore.setState({ ask: null });
  });

  it('lists every payment the renewal job will make, and the epoch after which nothing is funded', async () => {
    useNode('active');
    const c = await render(plans());
    await waitForText(c, 'What this node will pay next');
    const rows = [...byTestId(c, 'mkt-pay-steps')!.querySelectorAll('.mkt-payrow')].map((r) => [r.getAttribute('data-state'), r.textContent]);
    expect(rows.map(([state]) => state)).toEqual(['paid', 'scheduled', 'none']);
    expect(rows[0]![1]).toContain('Epoch 665 starts, already funded');
    expect(rows[1]![1]).toContain('epochs 666–670');
    expect(rows[1]![1]).toContain('5 TRAC each, 25 TRAC in all, plus up to 25 TRAC in top-ups, from the buyer wallet, which holds 42.5 TRAC');
    expect(rows[2]![1]).toContain('after 670');
    expect(text(c, 'mkt-subscription')).toContain('paid into the network\'s pool from the buyer wallet. Unused value is not refunded');
    expect(c.textContent).not.toContain(MISSING_COPY);
  });

  it('lists two refused payments of one epoch, each in a row of its own', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      editedNode('active', (method, url, body) => {
        if (method !== 'GET' || url !== '/api/marketplace/plan/schedule') return;
        const step = { fromEpoch: 665, toEpoch: 665, at: 0, state: 'refused' };
        body.steps = [{ ...step, refusal: 'TopUpOutcomeUnknown' }, { ...step, refusal: 'InsufficientAllowance' }];
      });
      const c = await render(plans());
      await waitForText(c, 'What this node will pay next');
      await waitUntil(() => byTestId(c, 'mkt-pay-steps') !== null, 'the schedule');
      const rows = [...byTestId(c, 'mkt-pay-steps')!.querySelectorAll('.mkt-payrow')].map((r) => r.getAttribute('data-state'));
      expect(rows).toEqual(['refused', 'refused']);
      expect(errors.mock.calls.filter((call) => /same key/.test(String(call[0])))).toEqual([]);
    } finally {
      errors.mockRestore();
    }
  });

  it('says why the next renewal would be refused in the words of its reason, and by its code from a node that sends no arguments', async () => {
    const short = ['7', '665', '5000000000000000000', '2000000000000000000'];
    for (const [args, says] of [
      [[...short, 'baseCapped'], 'The node would refuse this renewal now: The account has 2 TRAC left this window, its base capped per window: buy less, wait for the next window, or top up the account'],
      [undefined, "The node would refuse this renewal now: The account's allowance for this window is too small"],
    ] as const) {
      editedNode('active', (method, url, body) => {
        if (method !== 'GET' || url !== '/api/marketplace/plan') return;
        body.next = { epoch: 665, at: 0, cost: '5000000000000000000', costTrac: '5.0', refusal: 'InsufficientAllowance', ...(args ? { refusalArgs: [...args] } : {}) };
      });
      const c = await render(plans());
      await waitForText(c, 'What this node will pay next');
      await waitUntil(() => byTestId(c, 'mkt-renewal-refusal') !== null, 'the renewal refusal');
      expect(text(c, 'mkt-renewal-refusal')).toBe(says);
      expect(c.textContent).not.toContain(MISSING_COPY);
      await unmountAll();
    }
  });

  it('adds a service to the plan from the next epoch, paying nothing now, and never with PUT /plan', async () => {
    const node = useNode('active');
    const c = await render(plans());
    await waitForText(c, 'Not on your plan yet');
    await click(byTestId(c, `mkt-addplan-${FIXTURE_IDS.mistral24b}`));
    await click(byTestId(c, 'mkt-compose-continue'));
    const gate = text(c, 'mkt-confirm-gate');
    expect(gate).toContain('One confirmation: the plan from epoch 665');
    expect(gate).toContain('From epoch 665');
    expect(gate).toContain('Nothing is paid now. Epoch 664 stays as it is.');
    expect(gate).toContain('Also add it to epoch 664 now');
    expect((byTestId(c, 'mkt-gate-start-next')!.querySelector('input') as HTMLInputElement).checked).toBe(true);
    await click(byTestId(c, 'mkt-gate-confirm'));
    await waitUntil(() => node.writes.length === 1, 'the plan to be saved');
    expect(node.writes[0]!.method).toBe('POST');
    expect(node.writes[0]!.path).toBe('/api/marketplace/plan/changes');
    const body = node.writes[0]!.body as { fromEpoch: number; addNow?: unknown; plan: { services: Array<{ serviceId: string }> } };
    expect(body.fromEpoch).toBe(665);
    expect(body.addNow).toBeUndefined();
    expect(body.plan.services.map((s) => s.serviceId)).toContain(FIXTURE_IDS.mistral24b);
    expect(node.writes.some((w) => w.method === 'PUT')).toBe(false);
  });

  it('adds it to the running epoch as well only when that is chosen, naming what it pays', async () => {
    const node = useNode('active');
    const c = await render(plans());
    await waitForText(c, 'Not on your plan yet');
    await click(byTestId(c, `mkt-addplan-${FIXTURE_IDS.mistral24b}`));
    await click(byTestId(c, 'mkt-compose-continue'));
    expect(text(c, 'mkt-gate-start-now')).toContain('Pays 1 TRAC from the buyer wallet for the 15 h left. It is not refunded.');
    await click(byTestId(c, 'mkt-gate-start-now')!.querySelector('input'));
    expect(text(c, 'mkt-gate-confirm')).toBe('Save the plan and pay 1 TRAC now');
    await click(byTestId(c, 'mkt-gate-confirm'));
    await waitUntil(() => node.writes.length === 1, 'the plan to be saved');
    expect(node.writes[0]!.body).toMatchObject({
      fromEpoch: 665,
      addNow: { epoch: 664, services: [{ serviceId: FIXTURE_IDS.mistral24b, serviceClass: 'inference', value: '1000000000000000000' }] },
      // The key the node sends the addition at most once for.
      idempotencyKey: expect.stringMatching(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/),
    });
  });

  it('names the source that funded the running epoch for what is added to it now, not the plan\'s', async () => {
    const node = useNode('active');
    const c = await render(plans());
    await waitForText(c, 'Not on your plan yet');
    await click(byTestId(c, `mkt-addplan-${FIXTURE_IDS.mistral24b}`));
    // Later epochs from account 7; epoch 664 was funded from the buyer wallet, which pays a top-up of it.
    await click(byTestId(c, 'mkt-source-7'));
    await click(byTestId(c, 'mkt-compose-continue'));
    expect(text(c, 'mkt-gate-start-now')).toContain('Pays 1 TRAC from the buyer wallet for the 15 h left.');
    await click(byTestId(c, 'mkt-gate-start-now')!.querySelector('input'));
    await click(byTestId(c, 'mkt-gate-confirm'));
    await waitUntil(() => node.writes.length === 1, 'the plan to be saved');
    expect(node.writes[0]!.body).toMatchObject({ plan: { source: { kind: 'account', accountId: '7' } }, addNow: { epoch: 664 } });
  });

  it('costs what is added now at the discount of the account that funded the running epoch', async () => {
    editedNode('active', (method, _url, body) => {
      if (method !== 'GET' || !Array.isArray(body.subscriptions)) return;
      for (const s of body.subscriptions as Json[]) if (s.epoch === 664) s.source = { kind: 'account', accountId: '7', discountBps: 1_000 };
    });
    const c = await render(plans());
    await waitForText(c, 'Not on your plan yet');
    await click(byTestId(c, `mkt-addplan-${FIXTURE_IDS.mistral24b}`));
    await click(byTestId(c, 'mkt-source-wallet'));
    await click(byTestId(c, 'mkt-compose-continue'));
    // 1 TRAC less account 7's 10%, though the plan pays its later epochs from the buyer wallet.
    expect(text(c, 'mkt-gate-start-now')).toContain('Pays 0.9 TRAC from account 7 for the 15 h left.');
    await click(byTestId(c, 'mkt-gate-start-now')!.querySelector('input'));
    expect(text(c, 'mkt-gate-confirm')).toBe('Save the plan and pay 0.9 TRAC now');
  });

  it('adds to the running epoch once when a save whose answer was lost is confirmed again', async () => {
    const node = useNode('active');
    const toNode = globalThis.fetch;
    // The node takes the first save; its answer is lost, and so are the reads that would tell whether it landed.
    let losing = false;
    vi.stubGlobal('fetch', (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const path = new URL(url, 'http://fixture.localhost').pathname;
      const method = (init?.method ?? 'GET').toUpperCase();
      if (method === 'POST' && path === '/api/marketplace/plan/changes' && node.writes.length === 0) {
        await toNode(input, init);
        losing = true;
        throw new TypeError('Failed to fetch');
      }
      if (losing && method === 'GET' && (path === '/api/marketplace/plan' || path === '/api/marketplace/subscriptions')) throw new TypeError('Failed to fetch');
      return toNode(input, init);
    }) as typeof fetch);
    const c = await render(plans());
    await waitForText(c, 'Not on your plan yet');
    await click(byTestId(c, `mkt-addplan-${FIXTURE_IDS.mistral24b}`));
    await click(byTestId(c, 'mkt-compose-continue'));
    await click(byTestId(c, 'mkt-gate-start-now')!.querySelector('input'));
    await click(byTestId(c, 'mkt-gate-confirm'));
    await waitUntil(() => node.writes.length === 1 && text(c, 'mkt-confirm-gate').includes('Can\'t reach this node right now')
      && !(byTestId(c, 'mkt-gate-confirm') as HTMLButtonElement).disabled, 'the save to come back unsettled');
    expect((byTestId(c, 'mkt-gate-start-now')!.querySelector('input') as HTMLInputElement).checked).toBe(true);

    // The node answers again; Confirm on the same terms saves the plan, and pays for epoch 664 no second time.
    losing = false;
    await click(byTestId(c, 'mkt-gate-confirm'));
    await waitUntil(() => node.writes.length === 2, 'the plan to be saved again');
    const sent = node.writes.map((w) => w.body as { addNow?: unknown });
    expect(sent[0]!.addNow).toMatchObject({ epoch: 664, services: [{ serviceId: FIXTURE_IDS.mistral24b, value: '1000000000000000000' }] });
    expect(sent[1]!.addNow).toBeUndefined();
    const epoch = await (await toNode('/api/marketplace/subscriptions?epoch=664')).json() as { subscriptions: Array<{ epoch: number; budgets: Array<{ serviceId: string; value: string }> }> };
    const budget = epoch.subscriptions.find((s) => s.epoch === 664)!.budgets.find((b) => b.serviceId === FIXTURE_IDS.mistral24b);
    expect(budget?.value).toBe('1000000000000000000');
  });

  it('sends what the gate shows when a refused save is confirmed again after a top-up raised the running epoch', async () => {
    const node = useNode('active');
    const toNode = globalThis.fetch;
    // Each plan save as sent, the refused one too; a top-up waits on its way until it is let go.
    const saves: Array<{ addNow?: { services: Array<{ serviceId: string; value: string }> } }> = [];
    let topUpSent = false;
    let letTopUpGo = () => {};
    const topUpOnItsWay = new Promise<void>((resolve) => { letTopUpGo = resolve; });
    vi.stubGlobal('fetch', (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const path = new URL(url, 'http://fixture.localhost').pathname;
      const method = (init?.method ?? 'GET').toUpperCase();
      if (method === 'POST' && path.endsWith('/top-up')) {
        topUpSent = true;
        await topUpOnItsWay;
      }
      if (method === 'POST' && path === '/api/marketplace/plan/changes') {
        saves.push(JSON.parse(String(init?.body)));
        // The node refuses the first save outright: nothing of it lands.
        if (saves.length === 1) return new Response(JSON.stringify({ error: 'RateLimited()', code: 'RateLimited', retryable: true }), { status: 429, headers: { 'Content-Type': 'application/json' } });
      }
      return toNode(input, init);
    }) as typeof fetch);
    const c = await render(plans());
    await waitForText(c, 'Not on your plan yet');
    // A top-up adds 0.4 TRAC of mistral24b to epoch 664; its answer is on its way when its form is left.
    await click(byTestId(c, `mkt-addon-${FIXTURE_IDS.mistral24b}`));
    await type(byTestId(c, 'mkt-topup-amount'), '0.4');
    await waitUntil(() => !(byTestId(c, 'mkt-topup-confirm') as HTMLButtonElement).disabled, 'the top-up\'s dry run');
    await click(byTestId(c, 'mkt-topup-confirm'));
    await waitUntil(() => topUpSent, 'the top-up to be sent');

    // The plan change also adds mistral24b to epoch 664 at the plan's 1 TRAC; the node refuses it.
    await click(byTestId(c, `mkt-addplan-${FIXTURE_IDS.mistral24b}`));
    await click(byTestId(c, 'mkt-compose-continue'));
    await click(byTestId(c, 'mkt-gate-start-now')!.querySelector('input'));
    expect(text(c, 'mkt-gate-confirm')).toBe('Save the plan and pay 1 TRAC now');
    await click(byTestId(c, 'mkt-gate-confirm'));
    const gateError = () => byTestId(c, 'mkt-confirm-gate')?.querySelector('[data-testid="mkt-error-card"]')?.getAttribute('data-code');
    await waitUntil(() => saves.length === 1 && gateError() === 'RateLimited' && !(byTestId(c, 'mkt-gate-confirm') as HTMLButtonElement).disabled, 'the save to be refused');

    // The top-up lands and the page reads epoch 664 again: the gate asks for what is left, and Confirm sends that.
    letTopUpGo();
    await waitUntil(() => text(c, 'mkt-gate-confirm') === 'Save the plan and pay 0.6 TRAC now', 'the gate to show what is left to add');
    await click(byTestId(c, 'mkt-gate-confirm'));
    await waitUntil(() => saves.length === 2 && node.writes.some((w) => w.path === '/api/marketplace/plan/changes'), 'the plan to be saved');
    expect(saves.map((s) => s.addNow?.services.map((x) => [x.serviceId, x.value]))).toEqual([
      [[FIXTURE_IDS.mistral24b, '1000000000000000000']],
      [[FIXTURE_IDS.mistral24b, '600000000000000000']],
    ]);
    const epoch = await (await toNode('/api/marketplace/subscriptions?epoch=664')).json() as { subscriptions: Array<{ epoch: number; budgets: Array<{ serviceId: string; value: string }> }> };
    const budget = epoch.subscriptions.find((s) => s.epoch === 664)!.budgets.find((b) => b.serviceId === FIXTURE_IDS.mistral24b);
    expect(budget?.value).toBe('1000000000000000000');
    expect(c.textContent).not.toContain(MISSING_COPY);
  });

  it('stops renewing after saying what it stops, and extends the plan from the next epoch', async () => {
    const node = useNode('active');
    const c = await render(plans());
    await waitForText(c, 'What this node will pay next');
    await type(byTestId(c, 'mkt-extend-until'), '672');
    await click(byTestId(c, 'mkt-extend'));
    await waitForText(c, 'Saved: the plan renews until epoch 672, from epoch 665.');
    expect(node.writes[0]!.body).toMatchObject({ fromEpoch: 665, plan: { renew: true, renewUntilEpoch: 672 } });

    await click(byTestId(c, 'mkt-stop-renewing'));
    expect(text(c, 'mkt-stop-renewing-confirm')).toContain('The node pays nothing after epoch 665.');
    expect(node.writes).toHaveLength(1);
    await click(byTestId(c, 'mkt-stop-renewing-yes'));
    await waitForText(c, 'Saved: the plan does not renew after epoch 665.');
    expect(node.writes[1]!.body).toMatchObject({ fromEpoch: 665, plan: { renew: false } });
    await waitUntil(() => !(byTestId(c, 'mkt-pay-steps')?.textContent ?? '').includes('The node funds each epoch when it starts'), 'the schedule to stop renewing');
  });

  it('keeps the plan\'s limit on automatic top-ups when it extends the plan or stops renewing', async () => {
    // Top-ups turned off: a save that dropped the limit would turn them back on at the node's default.
    const writes = editedNode('active', (method, url, body) => { if (method === 'GET' && url === '/api/marketplace/plan') body.topUpLimit = 0; });
    const c = await render(plans());
    await waitForText(c, 'What this node will pay next');
    await type(byTestId(c, 'mkt-extend-until'), '672');
    await click(byTestId(c, 'mkt-extend'));
    await waitForText(c, 'Saved: the plan renews until epoch 672, from epoch 665.');
    await click(byTestId(c, 'mkt-stop-renewing'));
    await click(byTestId(c, 'mkt-stop-renewing-yes'));
    await waitForText(c, 'Saved: the plan does not renew after epoch 665.');
    expect(writes.map((w) => (w.body as { plan: { renew: boolean; topUpLimit?: number } }).plan)).toEqual([
      expect.objectContaining({ renew: true, renewUntilEpoch: 672, topUpLimit: 0 }),
      expect.objectContaining({ renew: false, topUpLimit: 0 }),
    ]);
  });
});

describe('marketplace Plans › Funding', () => {
  afterEach(async () => { await unmountAll(); useSubpages.setState({ plans: 'epoch' }); });

  it('changes where the plan is paid from, from the next epoch on', async () => {
    const node = useNode('active');
    useSubpages.setState({ plans: 'funding' });
    const c = await render(plans());
    await waitForText(c, 'Where the plan is paid from');
    expect(text(c, 'mkt-source-change')).toContain('A change applies from epoch 665. Epoch 664 is paid and stays as it is.');
    expect((byTestId(c, 'mkt-pick-wallet') as HTMLInputElement).checked).toBe(true);
    expect((byTestId(c, 'mkt-pick-account-9') as HTMLInputElement).disabled).toBe(true);
    expect(text(c, 'mkt-account-9')).toContain('Its owner has to turn service spending on and add this node as a buyer.');
    await click(byTestId(c, 'mkt-pick-account-7'));
    await click(byTestId(c, 'mkt-source-apply'));
    await waitForText(c, 'Saved: the plan is paid from the source picked from epoch 665.');
    expect(node.writes).toEqual([{ method: 'POST', path: '/api/marketplace/plan/changes', body: expect.objectContaining({ fromEpoch: 665, plan: expect.objectContaining({ source: { kind: 'account', accountId: '7' } }) }) }]);
  });

  it('keeps the plan\'s limit on automatic top-ups when it changes where the plan is paid from', async () => {
    const writes = editedNode('active', (method, url, body) => { if (method === 'GET' && url === '/api/marketplace/plan') body.topUpLimit = 0; });
    useSubpages.setState({ plans: 'funding' });
    const c = await render(plans());
    await waitForText(c, 'Where the plan is paid from');
    await click(byTestId(c, 'mkt-pick-account-7'));
    await click(byTestId(c, 'mkt-source-apply'));
    await waitForText(c, 'Saved: the plan is paid from the source picked from epoch 665.');
    expect(writes.map((w) => w.body)).toEqual([expect.objectContaining({ plan: expect.objectContaining({ source: { kind: 'account', accountId: '7' }, topUpLimit: 0 }) })]);
  });

  it('lists the access this node gives, removes a buyer after saying what that stops, and adds one', async () => {
    const node = useNode('active');
    useSubpages.setState({ plans: 'funding' });
    const c = await render(plans());
    await waitForText(c, 'Access you give');
    await waitForText(c, 'edge-lab-2');
    expect(text(c, `mkt-grant-${EDGE_LAB}`)).toContain('5 TRAC');
    expect(text(c, `mkt-grant-${EDGE_LAB}`)).toContain('1.2 TRAC');
    await click(byTestId(c, `mkt-grant-remove-${EDGE_LAB}`));
    expect(text(c, `mkt-grant-remove-${EDGE_LAB}-confirm`)).toContain('Removing edge-lab-2 from account 7 stops its running subscription at once.');
    await click(byTestId(c, `mkt-grant-remove-${EDGE_LAB}-yes`));
    await waitUntil(() => byTestId(c, `mkt-grant-${EDGE_LAB}`) === null, 'the buyer to go');
    expect(node.writes[0]).toMatchObject({ method: 'DELETE', path: `/api/marketplace/accounts/7/buyers/${EDGE_LAB}` });

    // Another node's buyer comes with the request that buyer's node signed, and is added on exactly its terms.
    const signed = signedRequest('7');
    await click(byTestId(c, 'mkt-grant-add'));
    await type(byTestId(c, 'mkt-grant-consent'), JSON.stringify(signed));
    expect(text(c, 'mkt-grant-terms')).toContain(NEW_BUYER);
    expect(text(c, 'mkt-grant-terms')).toContain('3 TRAC');
    expect(byTestId(c, 'mkt-grant-limit')).toBeNull();
    await click(byTestId(c, 'mkt-grant-send'));
    await waitUntil(() => byTestId(c, `mkt-grant-${NEW_BUYER}`) !== null, 'the new buyer');
    expect(node.writes[1]).toEqual({
      method: 'POST', path: '/api/marketplace/accounts/7/buyers',
      body: { buyer: NEW_BUYER, maxCostPerEpoch: '3000000000000000000', expiresAt: signed.terms.expiresAt, buyerSignature: signed.buyerSignature },
    });
  });

  it('never says that no other node may pay before the node has read its accounts, and reads them again', async () => {
    // The first read failed, so its answer lists no account.
    let reads = 0;
    editedNode('active', (method, url, body) => {
      if (method !== 'GET' || url !== '/api/marketplace/accounts') return;
      reads += 1;
      if (reads === 1) Object.assign(body, { accounts: [], accountsPending: true, accountsError: 'upstream timeout' });
    });
    useSubpages.setState({ plans: 'funding' });
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      const c = await render(plans());
      const given = () => byTestId(c, 'mkt-grants-given')!;
      await waitUntil(() => !!given()?.querySelector('[data-copy="treasury.accounts.failed"]'), 'the failed look-up');
      expect(given().textContent).toContain('upstream timeout');
      expect(given().querySelector('[data-copy="grants.given.none"]')).toBeNull();

      await act(async () => { vi.advanceTimersByTime(10_000); });
      await waitUntil(() => byTestId(c, `mkt-grant-${EDGE_LAB}`) !== null, 'the access this node gives');
      expect(given().querySelector('[data-copy="treasury.accounts.failed"]')).toBeNull();

      // With the list in, the panel stops reading on its own.
      await act(async () => { vi.advanceTimersByTime(60_000); });
      await flush();
      expect(reads).toBe(2);
      expect(c.textContent).not.toContain(MISSING_COPY);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps the access this node gives, and the way to remove it, while a later read of the list fails', async () => {
    editedNode('active', (method, url, body) => {
      if (method === 'GET' && url === '/api/marketplace/accounts') Object.assign(body, { accountsPending: true, accountsError: 'upstream timeout' });
    });
    useSubpages.setState({ plans: 'funding' });
    const c = await render(plans());
    await waitUntil(() => byTestId(c, `mkt-grant-${EDGE_LAB}`) !== null, 'the access this node gives');
    expect(byTestId(c, `mkt-grant-remove-${EDGE_LAB}`)).not.toBeNull();
    expect(byTestId(c, 'mkt-grants-given')!.querySelector('[data-copy="treasury.accounts.failed"]')?.textContent).toContain('upstream timeout');
  });

  it('says that no other node may pay once the node has read an empty list, not while it still reads', async () => {
    let reads = 0;
    editedNode('active', (method, url, body) => {
      if (method !== 'GET' || url !== '/api/marketplace/accounts') return;
      reads += 1;
      Object.assign(body, { accounts: [], accountsPending: reads === 1 });
    });
    useSubpages.setState({ plans: 'funding' });
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      const c = await render(plans());
      const shows = (key: string) => !!byTestId(c, 'mkt-grants-given')?.querySelector(`[data-copy="${key}"]`);
      await waitUntil(() => shows('treasury.accounts.pending'), 'the look-up that still runs');
      expect(shows('grants.given.none')).toBe(false);

      await act(async () => { vi.advanceTimersByTime(10_000); });
      await waitUntil(() => shows('grants.given.none'), 'the empty list');
      expect(shows('treasury.accounts.pending')).toBe(false);

      await act(async () => { vi.advanceTimersByTime(60_000); });
      await flush();
      expect(reads).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('adds no buyer from a request that is not a signed one, is for an account this node does not own, or has expired', async () => {
    const node = useNode('active');
    useSubpages.setState({ plans: 'funding' });
    const c = await render(plans());
    await waitForText(c, 'Access you give');
    await click(byTestId(c, 'mkt-grant-add'));
    const send = () => byTestId(c, 'mkt-grant-send') as HTMLButtonElement;
    expect(send().disabled).toBe(true);
    await type(byTestId(c, 'mkt-grant-consent'), '{"terms":');
    expect(text(c, 'mkt-grant-consent-problem')).toBe('This is not a request signed by a buyer\'s node. Paste it exactly as that node copied it.');
    expect(send().disabled).toBe(true);
    await type(byTestId(c, 'mkt-grant-consent'), JSON.stringify({ ...signedRequest('7'), buyerSignature: 'signed' }));
    expect(text(c, 'mkt-grant-consent-problem')).toContain('This is not a request signed by a buyer\'s node');
    await type(byTestId(c, 'mkt-grant-consent'), JSON.stringify(signedRequest('9')));
    expect(text(c, 'mkt-grant-consent-problem')).toBe('This request is for account 9, which this node does not own.');
    expect(byTestId(c, 'mkt-grant-terms')).toBeNull();
    expect(send().disabled).toBe(true);
    await type(byTestId(c, 'mkt-grant-consent'), JSON.stringify(signedRequest('7', Math.floor(Date.now() / 1000) - 60)));
    expect(text(c, 'mkt-grant-consent-problem')).toContain('This request expired');
    expect(send().disabled).toBe(true);
    await click(send());
    expect(node.writes).toEqual([]);
  });

  it('changes the grant of the row picked last, when Change is clicked on another row with the form open', async () => {
    const node = useNode('active');
    useSubpages.setState({ plans: 'funding' });
    const c = await render(plans());
    await waitForText(c, 'agent-runner');
    await click(byTestId(c, `mkt-grant-change-${EDGE_LAB}`));
    expect((byTestId(c, 'mkt-grant-limit') as HTMLInputElement).value).toBe('5');
    await click(byTestId(c, `mkt-grant-change-${AGENT_RUNNER}`));
    // The form holds the second row's grant now, not the first's terms.
    expect((byTestId(c, 'mkt-grant-limit') as HTMLInputElement).value).toBe('2');
    await type(byTestId(c, 'mkt-grant-limit'), '4');
    await click(byTestId(c, 'mkt-grant-send'));
    await waitUntil(() => node.writes.length === 1, 'the new limits to be sent');
    expect(node.writes[0]).toMatchObject({ method: 'POST', path: `/api/marketplace/accounts/7/buyers/${AGENT_RUNNER}/limits`, body: { maxCostPerEpoch: '4000000000000000000' } });
  });

  it('shows the access this node asked for, and uses an account a browser wallet owns, signed in the wallet', async () => {
    const node = useNode('active');
    useSubpages.setState({ plans: 'funding' });
    const c = await render(plans());
    await waitForText(c, 'Access you asked for');
    expect(text(c, 'mkt-asked-9')).toContain('Request for 10 TRAC per epoch');
    expect(text(c, 'mkt-asked-9')).toContain('the owner has not added this node yet');
    await click(byTestId(c, 'mkt-wallet-grant-open'));
    await click(byTestId(c, 'mkt-wallet-connect'));
    await waitForText(c, 'Account 12: 15% off, 300 TRAC left in its window');
    // The node prepares what the wallet sends, and sends nothing itself.
    await click(byTestId(c, 'mkt-wallet-prepare'));
    await waitForText(c, 'Your wallet sends one transaction:');
    expect(text(c, 'mkt-wallet-txs')).toContain('Add this node\'s buyer wallet to account 12, up to 10 TRAC per epoch until');
    await click(byTestId(c, 'mkt-wallet-sign'));
    await waitForText(c, 'Account 12 can pay for this node\'s plan from epoch 665.');
    await waitUntil(() => byTestId(c, 'mkt-account-12') !== null, 'account 12 among the sources');
    expect(node.writes.map((w) => `${w.method} ${w.path}`)).toEqual(['POST /api/marketplace/accounts/12/wallet-grant']);
  });

  it('turns an account\'s service spending on first, in a transaction of its own, then adds the buyer wallet', async () => {
    useNode('active');
    useSubpages.setState({ plans: 'funding' });
    const c = await render(plans());
    await waitForText(c, 'Use an account from my wallet');
    await click(byTestId(c, 'mkt-wallet-grant-open'));
    await click(byTestId(c, 'mkt-wallet-connect'));
    await waitForText(c, 'Account 13: 10% off, 120 TRAC left in its window, service spending off');
    await type(byTestId(c, 'mkt-wallet-account'), '13');
    await click(byTestId(c, 'mkt-wallet-prepare'));
    await waitForText(c, 'Your wallet sends 2 transactions, in this order:');
    expect(text(c, 'mkt-wallet-txs')).toContain('1Turn service spending on for account 13');
    await click(byTestId(c, 'mkt-wallet-sign'));
    await waitForText(c, 'Account 13 can pay for this node\'s plan from epoch 665.');
  });

  it('sends nothing for a consent the account has moved past, and prepares it again', async () => {
    const node = useNode('active');
    // The wallet's transactions go to the sample chain, not to the node's routes: watch them there.
    const walletSend = vi.spyOn(node, 'walletSend');
    useSubpages.setState({ plans: 'funding' });
    const c = await render(plans());
    await waitForText(c, 'Use an account from my wallet');
    await click(byTestId(c, 'mkt-wallet-grant-open'));
    await click(byTestId(c, 'mkt-wallet-connect'));
    await waitForText(c, 'Account 14: 20% off');
    await type(byTestId(c, 'mkt-wallet-account'), '14');
    await click(byTestId(c, 'mkt-wallet-prepare'));
    await waitForText(c, 'Your wallet sends one transaction:');
    // Its owner changed the account's grants elsewhere after this was prepared.
    await click(byTestId(c, 'mkt-wallet-sign'));
    await waitForText(c, 'Account 14\'s grants changed after this was prepared, so the contract would refuse it. Nothing was sent for it.');
    expect(walletSend).not.toHaveBeenCalled();
    await click(byTestId(c, 'mkt-wallet-prepare-again'));
    await waitForText(c, 'Your wallet sends one transaction:');
    await click(byTestId(c, 'mkt-wallet-sign'));
    await waitForText(c, 'Account 14 can pay for this node\'s plan from epoch 665.');
    expect(walletSend).toHaveBeenCalledTimes(1);
    expect(walletSend.mock.results[0]?.value).toMatchObject({ landed: true });
    expect(node.writes.map((w) => `${w.method} ${w.path}`)).toEqual(['POST /api/marketplace/accounts/14/wallet-grant', 'POST /api/marketplace/accounts/14/wallet-grant']);
  });

  it('connects no wallet away from the sample node, and sends nothing', async () => {
    window.__DKG_MARKETPLACE_FIXTURE__ = false;
    try {
      const node = useNode('active');
      useSubpages.setState({ plans: 'funding' });
      const c = await render(plans());
      await waitForText(c, 'Use an account from my wallet');
      await click(byTestId(c, 'mkt-wallet-grant-open'));
      await click(byTestId(c, 'mkt-wallet-connect'));
      await waitForText(c, 'No browser wallet is available on this page');
      expect(node.writes).toEqual([]);
    } finally {
      window.__DKG_MARKETPLACE_FIXTURE__ = true;
    }
  });

  it('says a request the owner can no longer add is out of date, and signs it again', async () => {
    const node = useNode('active');
    useSubpages.setState({ plans: 'funding' });
    const c = await render(plans());
    await waitForText(c, 'Access you asked for');
    expect(byTestId(c, 'mkt-asked-11')?.getAttribute('data-state')).toBe('stale');
    expect(text(c, 'mkt-asked-11')).toContain('the account\'s grants changed after this node signed, so the owner can no longer add it');
    await click(byTestId(c, 'mkt-asked-again-11'));
    await waitUntil(() => byTestId(c, 'mkt-asked-11')?.getAttribute('data-state') === 'waiting', 'a new request for account 11');
    expect(node.writes).toEqual([{ method: 'POST', path: '/api/marketplace/accounts/11/buyer-consent', body: expect.objectContaining({ maxCostPerEpoch: '4000000000000000000' }) }]);
  });

  it('reads the access given and asked for from the account read, and says when the node keeps no requests', async () => {
    // A node that predates them answers the accounts without the requests it signed, and without each grant's use.
    editedNode('active', (method, url, body) => {
      if (method !== 'GET' || url !== '/api/marketplace/accounts') return;
      delete body.consents;
      for (const a of body.accounts as Json[]) for (const g of a.buyerWallets as Json[]) { delete g.usedThisEpoch; delete g.usedThisEpochTrac; }
    });
    useSubpages.setState({ plans: 'funding' });
    const c = await render(plans());
    await waitForText(c, 'This node does not keep the requests it signed. That needs a newer node.');
    await waitForText(c, 'edge-lab-2');
    expect(text(c, `mkt-grant-${EDGE_LAB}`)).toContain('not known');
  });
});

describe('marketplace Plans › History', () => {
  afterEach(async () => { await unmountAll(); useSubpages.setState({ plans: 'epoch' }); });

  it('says plainly when the node keeps no statements yet, and still shows the reconciliation', async () => {
    const node = fixtureFetch('active');
    vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => (String(input) === '/api/marketplace/statements'
      ? Promise.resolve(new Response(JSON.stringify({ error: 'Not found' }), { status: 404 }))
      : node(input, init)));
    useSubpages.setState({ plans: 'history' });
    const c = await render(plans());
    await waitForText(c, 'This node does not keep statements yet: that needs a newer node.');
    expect(byTestId(c, 'mkt-history')?.querySelector('[data-testid="mkt-error-card"]')).toBeNull();
  });

  it('gives a statement per epoch: paid, used, unused, by service, with an export', async () => {
    useNode('active');
    useSubpages.setState({ plans: 'history' });
    const c = await render(plans());
    await waitForText(c, 'Statements');
    await waitForText(c, 'Epoch 663');
    expect(byTestId(c, 'mkt-statement-664')?.getAttribute('data-final')).toBe('false');
    expect(text(c, 'mkt-statement-664')).toContain('8 calls so far: 1.37 TRAC used, 0.155 TRAC held');
    expect(text(c, 'mkt-statement-663')).toContain('214 calls: 4.62 TRAC used, 0.38 TRAC unused');
    expect(text(c, 'mkt-statement-662')).toContain('Paid 4.5 TRAC from account 7 for 5 TRAC of service');
    await click(byTestId(c, 'mkt-statement-open-663'));
    expect(byTestId(c, 'mkt-statement-lines-663')?.querySelectorAll('tbody tr')).toHaveLength(3);
    expect(byTestId(c, 'mkt-history-export')).not.toBeNull();
    await flush();
    expect(byTestId(c, 'mkt-reconciliation')).not.toBeNull();
  });
});
