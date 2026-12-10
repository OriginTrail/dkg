// @vitest-environment happy-dom
// The node's automatic top-ups on the Plans page: the limit composed with the
// renewal and saved with the plan, the cap kept for the epoch, the lines the
// confirmation adds (who pays, the most an epoch then costs, the running epoch
// taking the limit at once), the plan's own line and its schedule's, and each
// budget's top-ups this epoch against its limit, with when the next is
// expected, a budget that gets no more, top-ups turned off, and the last one's
// refusal with what to do about it.
import { afterEach, describe, expect, it } from 'vitest';
import { topUpCostMost } from '../src/ui/marketplace/purchase/model.js';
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
    expect(text(c, 'mkt-topups-off')).toBe('Automatic top-ups are off: a budget that runs out stops its calls until you top it up or the next epoch starts. To turn them on, change the plan.');
    expect(c.querySelector('[data-testid^="mkt-topups-0x"]')).toBeNull();
    expect(byTestId(c, `mkt-topup-auto-${FIXTURE_IDS.llama8b}`)).toBeNull();
    expect(byTestId(c, `mkt-topup-${FIXTURE_IDS.llama8b}`)).toBeTruthy();
  });

  it('says why the last automatic top-up was refused, and that the node sends no other until a budget is topped up by hand', async () => {
    topUpsNode((t) => Object.assign(t, { refusal: 'ERC20InsufficientBalance', refusalArgs: [`0x${'ab'.repeat(20)}`, '0', wei(0.5)] }));
    const c = await render(plans());
    await waitForText(c, 'The last automatic top-up was refused');
    expect(text(c, 'mkt-topups-refused')).toBe('The last automatic top-up was refused: the buyer wallet doesn\'t hold enough TRAC. The node won\'t try again until you top a budget up yourself, so add TRAC to the wallet first.');
  });

  it('says another reason in its own words, mid-sentence', async () => {
    topUpsNode((t) => Object.assign(t, { refusal: 'GrantRevoked', refusalArgs: ['7'] }));
    const c = await render(plans());
    await waitForText(c, 'The last automatic top-up was refused');
    expect(text(c, 'mkt-topups-refused')).toBe('The last automatic top-up was refused: the account removed this node\'s buyer wallet. The node won\'t try again until you top a budget up yourself.');
  });

  it('says when the last automatic top-up went unanswered, not that it was refused', async () => {
    topUpsNode((t) => Object.assign(t, { refusal: 'TopUpOutcomeUnknown', refusalArgs: ['auto/0x01/1'] }));
    const c = await render(plans());
    await waitForText(c, 'can\'t tell yet');
    expect(text(c, 'mkt-topups-refused')).toBe('The node can\'t tell yet whether the last automatic top-up went through, so it won\'t send another until it knows. If a budget runs out meanwhile, top it up yourself.');
  });

  it('says top-ups are off because the plan does not renew', async () => {
    editedNode('active', (method, url, body) => {
      if (method !== 'GET' || url !== '/api/marketplace/plan') return;
      body.renew = false;
      for (const s of (body.topUps as { services: Json[] }).services) Object.assign(s, { limit: '0', limitTrac: '0', topUpAt: null });
    });
    const c = await render(plans());
    await waitForText(c, 'Automatic top-ups are off');
    expect(text(c, 'mkt-topups-off')).toBe('Automatic top-ups are off because the plan doesn\'t renew.');
    expect(byTestId(c, 'mkt-plan-topups')).toBeNull();
  });

  it('says on the plan what top-ups may add, and what they may add to each scheduled epoch', async () => {
    topUpsNode();
    const c = await render(plans());
    await waitForText(c, 'The node funds each epoch when it starts');
    expect(text(c, 'mkt-plan-topups')).toBe('Automatic top-ups: up to 1 times each budget per epoch');
    expect(text(c, 'mkt-pay-steps')).toContain('5 TRAC each, 25 TRAC in all, plus up to 25 TRAC in top-ups, from the buyer wallet, which holds 42.5 TRAC');
  });

  it('adds nothing for top-ups to a plan whose limit is 0', async () => {
    editedNode('active', (method, url, body) => {
      if (method === 'GET' && url === '/api/marketplace/plan') body.topUpLimit = 0;
    });
    const c = await render(plans());
    await waitForText(c, 'The node funds each epoch when it starts');
    expect(byTestId(c, 'mkt-plan-topups')).toBeNull();
    expect(text(c, 'mkt-pay-steps')).toContain('5 TRAC each, 25 TRAC in all, from the buyer wallet, which holds 42.5 TRAC');
  });

  it('costs top-ups at most the limit times the value, less the paying source\'s discount, rounded up', () => {
    expect(topUpCostMost(10n * TRAC, 1.5, 1_000)).toBe(135n * TRAC / 10n);
    expect(topUpCostMost(5n * TRAC, 1)).toBe(5n * TRAC);
    // A wei's share is never cut: 0.9999 of 3 wei is 3.
    expect(topUpCostMost(3n, 0.9999)).toBe(3n);
    expect(topUpCostMost(0n, 10, 500)).toBe(0n);
  });

  it('names the limit by its own sentence, and marks one the node does not take as invalid, pointing to the reason', async () => {
    topUpsNode();
    const c = await render(plans());
    await waitForText(c, 'Epoch 665 starts, already funded');
    await click(byTestId(c, 'mkt-change-plan'));
    const input = () => byTestId(c, 'mkt-topup-limit') as HTMLInputElement;
    expect(input().getAttribute('aria-label')).toBeNull();
    expect(input().closest('label')?.textContent).toContain('Top up a budget automatically before it runs out, adding up to');
    expect(input().getAttribute('aria-invalid')).toBeNull();
    await type(input(), 'x');
    expect(input().getAttribute('aria-invalid')).toBe('true');
    const reason = c.ownerDocument.getElementById(input().getAttribute('aria-describedby') ?? '');
    expect(reason?.textContent).toBe('The top-up limit is a number from 0 to 10, with at most four decimals');
    await type(input(), '2');
    expect(input().getAttribute('aria-invalid')).toBeNull();
    expect(input().getAttribute('aria-describedby')).toBeNull();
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
    // Who pays, and the most an epoch then costs; the running epoch takes the limit at once.
    expect(text(c, 'mkt-gate-topups')).toBe('If a budget runs low, the node tops it up from the buyer wallet, adding up to 2.5 times its value per epoch. With top-ups, an epoch costs at most 17.5 TRAC instead of 5 TRAC.');
    expect(text(c, 'mkt-gate-topups-now')).toBe('The limit applies from now, epoch 664 included.');
    expect(text(c, 'mkt-confirm-gate')).toContain('With top-ups on, the node tops a budget up as it nears 95%, up to the limit you set.');
    await click(byTestId(c, 'mkt-gate-cancel'));
    await type(byTestId(c, 'mkt-topup-limit'), '0');
    await click(cont());
    expect(text(c, 'mkt-gate-topups')).toBe('Automatic top-ups are off: when a budget runs out, its calls stop until you top it up or the next epoch starts.');
    expect(byTestId(c, 'mkt-gate-topups-now')).toBeNull();
    expect(text(c, 'mkt-confirm-gate')).toContain('Each budget stops at 95% of its value');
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
    expect(text(c, 'mkt-gate-topups')).toBe('Automatic top-ups are off: when a budget runs out, its calls stop until you top it up or the next epoch starts.');
    await click(byTestId(c, 'mkt-gate-confirm'));
    await flush(50);
    const saved = savedPlans(writes);
    expect(saved).toHaveLength(1);
    expect((saved[0].body as { plan: Json }).plan).toMatchObject({ renew: false, topUpLimit: 3 });
  });
  it('costs a plan paid from an account at its discount, and names the source the running epoch\'s top-ups come from', async () => {
    topUpsNode();
    const c = await render(plans());
    await waitForText(c, 'Epoch 665 starts, already funded');
    await click(byTestId(c, 'mkt-change-plan'));
    await click(byTestId(c, 'mkt-source-7'));
    await click(byTestId(c, 'mkt-compose-continue'));
    // Account 7 takes 10% off: 4.5 TRAC an epoch, and at most 4.5 more in top-ups.
    expect(text(c, 'mkt-gate-topups')).toBe('If a budget runs low, the node tops it up from account 7, adding up to 1 times its value per epoch. With top-ups, an epoch costs at most 9 TRAC instead of 4.5 TRAC.');
    expect(text(c, 'mkt-gate-topups-now')).toBe('The limit applies from now, epoch 664 included, whose top-ups come from the buyer wallet.');
  });
});
