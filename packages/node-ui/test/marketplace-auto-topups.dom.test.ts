// @vitest-environment happy-dom
// The node's automatic top-ups on the Plans page: the limit composed with the
// renewal and saved with the plan, the cap kept for the epoch, the line the
// confirmation adds, and each budget's top-ups this epoch against its limit,
// with when the next is expected, a budget that gets no more, top-ups turned
// off, and the last one's refusal.
import { afterEach, describe, expect, it } from 'vitest';
import { useMarketplaceDraftStore } from '../src/ui/marketplace/draftStore.js';
import { FIXTURE_IDS } from '../src/ui/marketplace/api/fixtures.js';
import { MISSING_COPY, byTestId, click, flush, render, type, unmountAll, waitForText } from './helpers/marketplace-render.js';
import { editedNode, plans, type Json } from './helpers/marketplace-nodes.js';

const TRAC = 1_000_000_000_000_000_000n;
const HOUR = 3_600;
const wei = (trac: number) => ((BigInt(Math.round(trac * 1_000)) * TRAC) / 1_000n).toString();
const text = (c: HTMLElement, id: string) => byTestId(c, id)?.textContent ?? '';
/** The plans saved, each from its start epoch on. */
const savedPlans = (writes: Array<{ method: string; url: string; body: unknown }>) => writes.filter((w) => w.method === 'POST' && w.url === '/api/marketplace/plan/changes');

/** The fixture node whose plan answers the running epoch's top-ups `edit` sets, keeping each write. */
function topUpsNode(edit: (topUps: Json & { services: Json[] }) => void = () => undefined) {
  return editedNode('active', (method, url, body) => {
    if (method !== 'GET' || url !== '/api/marketplace/plan') return;
    edit(body.topUps as Json & { services: Json[] });
  });
}

/** One budget's top-ups, as the node answers them. */
function budget(topUps: { services: Json[] }, serviceId: string, set: { toppedUp?: number; limit?: number; runsOutAt?: number | null; topUpAt?: number | null }): void {
  const b = topUps.services.find((s) => s.serviceId === serviceId)!;
  if (set.toppedUp !== undefined) Object.assign(b, { toppedUp: wei(set.toppedUp), toppedUpTrac: String(set.toppedUp) });
  if (set.limit !== undefined) Object.assign(b, { limit: wei(set.limit), limitTrac: String(set.limit) });
  if (set.runsOutAt !== undefined) b.runsOutAt = set.runsOutAt;
  if (set.topUpAt !== undefined) b.topUpAt = set.topUpAt;
}

const now = () => Math.floor(Date.now() / 1000);

describe('marketplace automatic top-ups', () => {
  afterEach(async () => {
    await unmountAll();
    useMarketplaceDraftStore.setState({ ask: null });
  });

  it('shows each budget\'s top-ups this epoch against its limit, and the one the node is sending now', async () => {
    topUpsNode();
    const c = await render(plans());
    await waitForText(c, 'Top-ups this epoch');
    expect(text(c, `mkt-topups-${FIXTURE_IDS.qwen14b}`)).toBe('Top-ups this epoch: 0 of 3 TRAC');
    expect(text(c, `mkt-topups-${FIXTURE_IDS.qwen7b}`)).toBe('Top-ups this epoch: 0 of 1.5 TRAC');
    // The budget at its soft ceiling: the node is topping it up, and a top-up by hand is still offered.
    expect(text(c, `mkt-topup-auto-${FIXTURE_IDS.llama8b}`)).toBe('The node is topping it up now');
    expect(byTestId(c, `mkt-topup-${FIXTURE_IDS.llama8b}`)).toBeTruthy();
    expect(byTestId(c, 'mkt-topups-off')).toBeNull();
    expect(byTestId(c, 'mkt-topups-refused')).toBeNull();
    expect(c.textContent).not.toContain(MISSING_COPY);
  });

  it('says when the node expects the next top-up, and when a budget gets no more this epoch', async () => {
    topUpsNode((t) => {
      budget(t, FIXTURE_IDS.qwen14b, { toppedUp: 1.5, limit: 3, runsOutAt: now() + 5 * HOUR, topUpAt: now() + 2 * HOUR });
      // Its limit used: it runs out, and waits.
      budget(t, FIXTURE_IDS.qwen7b, { toppedUp: 1.5, limit: 1.5, runsOutAt: now() + 4 * HOUR, topUpAt: null });
    });
    const c = await render(plans());
    await waitForText(c, 'Top-ups this epoch');
    expect(text(c, `mkt-topups-${FIXTURE_IDS.qwen14b}`)).toBe('Top-ups this epoch: 1.5 of 3 TRAC');
    expect(text(c, `mkt-topup-next-${FIXTURE_IDS.qwen14b}`)).toBe('At this pace the node tops it up in 2 h');
    expect(text(c, `mkt-topups-${FIXTURE_IDS.qwen7b}`)).toBe('Top-ups this epoch: 1.5 of 1.5 TRAC · no more automatic top-ups this epoch');
    // No top-up is coming: its own pace says how it stands.
    expect(byTestId(c, `mkt-topup-next-${FIXTURE_IDS.qwen7b}`)).toBeNull();
    expect(c.textContent).not.toContain(MISSING_COPY);
  });

  it('says when automatic top-ups are off, and shows no budget\'s', async () => {
    topUpsNode((t) => {
      for (const s of t.services) budget(t, s.serviceId as string, { limit: 0, topUpAt: null });
    });
    const c = await render(plans());
    await waitForText(c, 'Automatic top-ups are off');
    expect(text(c, 'mkt-topups-off')).toBe('Automatic top-ups are off: a budget that runs out waits for a top-up you send, or for the next epoch.');
    expect(c.querySelector('[data-testid^="mkt-topups-0x"]')).toBeNull();
    expect(byTestId(c, `mkt-topup-auto-${FIXTURE_IDS.llama8b}`)).toBeNull();
    expect(byTestId(c, `mkt-topup-${FIXTURE_IDS.llama8b}`)).toBeTruthy();
  });

  it('says why the last automatic top-up was refused, in the words of its reason', async () => {
    topUpsNode((t) => Object.assign(t, { refusal: 'ERC20InsufficientBalance', refusalArgs: [`0x${'ab'.repeat(20)}`, '0', wei(0.5)] }));
    const c = await render(plans());
    await waitForText(c, 'The last automatic top-up was refused');
    expect(text(c, 'mkt-topups-refused')).toBe('The last automatic top-up was refused: The buyer wallet does not hold enough TRAC');
  });

  it('says when the last automatic top-up went unanswered, not that it was refused', async () => {
    topUpsNode((t) => Object.assign(t, { refusal: 'TopUpOutcomeUnknown', refusalArgs: ['auto/0x01/1'] }));
    const c = await render(plans());
    await waitForText(c, 'cannot tell yet');
    expect(text(c, 'mkt-topups-refused')).toBe('The node cannot tell yet whether the last automatic top-up went through: no other goes until it shows on chain, or until you top up by hand.');
  });

  it('sets the limit with the renewal, refuses one out of range or finer than four decimals, says what the confirmation tops up, and saves 0 to turn them off', async () => {
    const writes = topUpsNode();
    const c = await render(plans());
    await waitForText(c, 'Epoch 665 starts, already funded');
    await click(byTestId(c, 'mkt-change-plan'));
    // The limit the plan holds, and the cap a budget keeps for its epoch.
    expect((byTestId(c, 'mkt-topup-limit') as HTMLInputElement).value).toBe('1');
    expect(text(c, 'mkt-cap-note')).toContain('a cap you change here applies from the next epoch');
    const cont = () => byTestId(c, 'mkt-compose-continue') as HTMLButtonElement;
    for (const bad of ['11', '-1', 'x', '', '0.00005']) {
      await type(byTestId(c, 'mkt-topup-limit'), bad);
      expect(cont().disabled).toBe(true);
      expect(text(c, 'mkt-compose-actions')).toContain('The top-up limit is a number from 0 to 10, with at most four decimals');
    }
    await type(byTestId(c, 'mkt-topup-limit'), '2.5');
    await click(cont());
    expect(text(c, 'mkt-gate-topups')).toBe('If this runs out, the node tops it up automatically, up to your monthly limit (2.5 times each budget\'s amount).');
    await click(byTestId(c, 'mkt-gate-cancel'));
    await type(byTestId(c, 'mkt-topup-limit'), '0');
    await click(cont());
    expect(text(c, 'mkt-gate-topups')).toBe('The node does not top it up automatically: when a budget runs out, its calls wait for a top-up you send, or for the next epoch.');
    await click(byTestId(c, 'mkt-gate-confirm'));
    await flush(50);
    const saved = savedPlans(writes);
    expect(saved).toHaveLength(1);
    expect((saved[0].body as { plan: Json }).plan).toMatchObject({ renew: true, topUpLimit: 0 });
    expect(c.textContent).not.toContain(MISSING_COPY);
  });

  it('shows no limit for a plan that does not renew, and keeps the one it has', async () => {
    const writes = topUpsNode();
    const c = await render(plans());
    await waitForText(c, 'Epoch 665 starts, already funded');
    await click(byTestId(c, 'mkt-change-plan'));
    await type(byTestId(c, 'mkt-topup-limit'), '3');
    await click(byTestId(c, 'mkt-renew')?.querySelector('input[type="checkbox"]'));
    expect(byTestId(c, 'mkt-topup-limit')).toBeNull();
    await click(byTestId(c, 'mkt-compose-continue'));
    expect(text(c, 'mkt-gate-topups')).toBe('The node does not top it up automatically: when a budget runs out, its calls wait for a top-up you send, or for the next epoch.');
    await click(byTestId(c, 'mkt-gate-confirm'));
    await flush(50);
    const saved = savedPlans(writes);
    expect(saved).toHaveLength(1);
    expect((saved[0].body as { plan: Json }).plan).toMatchObject({ renew: false, topUpLimit: 3 });
  });
});
