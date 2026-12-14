// @vitest-environment happy-dom
// The node's automatic top-ups on the Plans page: the limit composed with the
// renewal and saved with the plan, the cap kept for the epoch, the lines the
// confirmation adds (who pays, the most an epoch then costs, the running epoch
// taking the limit at once, and the most that lets its own budgets add), the
// plan's own line and its schedule's, and each
// budget's top-ups this epoch against its limit, with when the next is
// expected, a budget that gets no more, top-ups turned off, and the last one's
// refusal with what to do about it.
import { afterEach, describe, expect, it } from 'vitest';
import { runningTopUpCostMost, topUpCostMost } from '../src/ui/marketplace/purchase/model.js';
import type { PlanTopUps, Subscription } from '../src/ui/marketplace/api/types.js';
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

/** Reads where the running epoch holds 100 TRAC with top-ups off, under a plan of 1 TRAC. */
function hundredRunning(method: string, _url: string, body: Json): void {
  const running: Record<string, number> = { [FIXTURE_IDS.qwen14b]: 60, [FIXTURE_IDS.qwen7b]: 30, [FIXTURE_IDS.llama8b]: 10 };
  const saved: Record<string, number> = { [FIXTURE_IDS.qwen14b]: 0.6, [FIXTURE_IDS.qwen7b]: 0.3, [FIXTURE_IDS.llama8b]: 0.1 };
  const trac = (to: Json, key: string, n: number) => Object.assign(to, { [key]: wei(n), [`${key}Trac`]: String(n) });
  if (method !== 'GET') return;
  if (Array.isArray(body.subscriptions)) {
    for (const s of body.subscriptions as Json[]) if (s.epoch === 664) for (const b of s.budgets as Json[]) trac(b, 'value', running[b.serviceId as string]!);
  }
  if (Array.isArray(body.services) && body.topUps) {
    body.topUpLimit = 0;
    for (const s of body.services as Json[]) trac(s, 'value', saved[s.serviceId as string]!);
    for (const t of (body.topUps as { services: Json[] }).services) trac(trac(t, 'own', running[t.serviceId as string]!), 'limit', 0);
  }
}

/** The fixture node whose epoch 665 is not funded yet, its reads edited by `edit` too, keeping each write. */
function nextUnfundedNode(edit: (method: string, url: string, body: Json) => void) {
  return editedNode('active', (method, url, body) => {
    if (method === 'GET' && Array.isArray(body.subscriptions)) body.subscriptions = (body.subscriptions as Json[]).filter((s) => s.epoch !== 665);
    edit(method, url, body);
  });
}

/** Fund epoch 665 from the plan, its limit typed as `limit` if given, up to the confirmation, once the dry run costs `cost` TRAC. */
async function fundNextToConfirm(c: HTMLElement, cost: string, limit?: string): Promise<void> {
  await waitForText(c, 'Epoch 665 is not funded');
  await click(byTestId(c, 'mkt-fund-next'));
  if (limit !== undefined) await type(byTestId(c, 'mkt-topup-limit'), limit);
  await flush(300);
  await waitForText(c, `Costs ${cost} TRAC from the buyer wallet for epoch 665`);
  await click(byTestId(c, 'mkt-compose-continue'));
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
    expect(text(c, `mkt-topups-${FIXTURE_IDS.qwen7b}`)).toBe('Top-ups this epoch: 1.5 of 1.5 TRAC, no more automatic top-ups this epoch');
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

  it('caps the running epoch as the node does, at whole values where it has not reported, rounding the discount up', () => {
    const running = (source: Subscription['source']) => ({ epoch: 664, source, budgets: [{ serviceId: '0xAA', value: wei(3) }, { serviceId: '0xBB', value: wei(1) }] }) as unknown as Subscription;
    const report = (epoch: number) => ({ epoch, services: [{ serviceId: '0xaa', own: wei(2), toppedUp: wei(0.5) }] }) as unknown as PlanTopUps;
    const wallet = running({ kind: 'wallet' });
    // None read yet, or another epoch's: each budget at its whole value, with none had.
    expect(runningTopUpCostMost(wallet, null, 1)).toBe(4n * TRAC);
    expect(runningTopUpCostMost(wallet, report(663), 1)).toBe(4n * TRAC);
    // This epoch's: 2 TRAC of its own less the 0.5 it had, whatever the case of its id, and the other one whole.
    expect(runningTopUpCostMost(wallet, report(664), 1)).toBe(BigInt(wei(2.5)));
    // Half the limit, with 1 TRAC a plan change adds now: (3 + 1 + 1) / 2.
    expect(runningTopUpCostMost(wallet, null, 0.5, [{ serviceId: '0xCC', value: wei(1) } as never])).toBe(BigInt(wei(2.5)));
    // From an account at 10% off, a wei's share is never cut.
    const one = { epoch: 664, source: { kind: 'account', accountId: '7', discountBps: 1_000 }, budgets: [{ serviceId: '0xAA', value: '1' }] } as unknown as Subscription;
    expect(runningTopUpCostMost(one, null, 1)).toBe(1n);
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
    // The rest waits for the next renewal, but the top-up limit applies now.
    expect(c.querySelector('[data-copy="composer.note.plan.topups"]')?.textContent).toContain('except the automatic top-up limit: that applies from now, this epoch included');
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
    // The running epoch's 5 TRAC of its own, at 2.5 times.
    expect(text(c, 'mkt-gate-topups-now')).toBe('The limit applies from now, epoch 664 included. Epoch 664 can cost up to 12.5 TRAC more in top-ups.');
    expect(text(c, 'mkt-confirm-gate')).toContain('With top-ups on, the node adds to the budget as it nears 95%, up to the limit you set.');
    await click(byTestId(c, 'mkt-gate-cancel'));
    await type(byTestId(c, 'mkt-topup-limit'), '0');
    await click(cont());
    expect(text(c, 'mkt-gate-topups')).toBe('Automatic top-ups are off: when a budget runs out, its calls stop until you top it up or the next epoch starts.');
    expect(byTestId(c, 'mkt-gate-topups-now')).toBeNull();
    expect(text(c, 'mkt-confirm-gate')).toContain('Once 95% of that budget is used, calls to that service stop');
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
    expect(text(c, 'mkt-gate-topups-now')).toBe('The limit applies from now, epoch 664 included, whose top-ups come from the buyer wallet. Epoch 664 can cost up to 5 TRAC more in top-ups.');
  });

  it('says what the limit lets the running epoch\'s own budgets add, however small the plan saved', async () => {
    // The running epoch holds 100 TRAC with top-ups off; the plan saved holds 1 TRAC, and turns them on at 1 times.
    editedNode('active', hundredRunning);
    const c = await render(plans());
    await waitForText(c, 'Epoch 665 starts, already funded');
    await click(byTestId(c, 'mkt-change-plan'));
    await type(byTestId(c, 'mkt-topup-limit'), '1');
    await click(byTestId(c, 'mkt-compose-continue'));
    // An epoch of the plan saved costs at most 2 TRAC; the running one's own budgets take the limit now.
    expect(text(c, 'mkt-gate-topups')).toBe('If a budget runs low, the node tops it up from the buyer wallet, adding up to 1 times its value per epoch. With top-ups, an epoch costs at most 2 TRAC instead of 1 TRAC.');
    expect(text(c, 'mkt-gate-topups-now')).toBe('The limit applies from now, epoch 664 included. Epoch 664 can cost up to 100 TRAC more in top-ups.');
  });

  it('counts the top-ups the running epoch already had, at the discount of the account that funded it', async () => {
    editedNode('active', (method, _url, body) => {
      if (method !== 'GET') return;
      if (Array.isArray(body.subscriptions)) {
        for (const s of body.subscriptions as Json[]) if (s.epoch === 664) s.source = { kind: 'account', accountId: '7', discountBps: 1_000 };
      }
      if (Array.isArray(body.services) && body.topUps) {
        const topUps = body.topUps as Json & { services: Json[] };
        // 1 TRAC of 3 had, more than all 1.5 had, and one budget not read yet, which counts whole.
        budget(topUps, FIXTURE_IDS.qwen14b, { toppedUp: 1 });
        budget(topUps, FIXTURE_IDS.qwen7b, { toppedUp: 2 });
        topUps.services = topUps.services.filter((s) => s.serviceId !== FIXTURE_IDS.llama8b);
      }
    });
    const c = await render(plans());
    await waitForText(c, 'Epoch 665 starts, already funded');
    await click(byTestId(c, 'mkt-change-plan'));
    await click(byTestId(c, 'mkt-compose-continue'));
    // 2 + 0 + 0.5 TRAC, from account 7 at 10% off.
    expect(text(c, 'mkt-gate-topups-now')).toBe('The limit applies from now, epoch 664 included, whose top-ups come from account 7. Epoch 664 can cost up to 2.25 TRAC more in top-ups.');
  });

  it('adds what a plan change pays into the running epoch to what its top-ups can add, only when that is chosen', async () => {
    topUpsNode();
    const c = await render(plans());
    await waitForText(c, 'Not on your plan yet');
    await click(byTestId(c, `mkt-addplan-${FIXTURE_IDS.mistral24b}`));
    await click(byTestId(c, 'mkt-compose-continue'));
    const most = (trac: number) => `The limit applies from now, epoch 664 included. Epoch 664 can cost up to ${trac} TRAC more in top-ups.`;
    expect(text(c, 'mkt-gate-topups-now')).toBe(most(5));
    // Added now, the new 1 TRAC budget takes the limit too.
    await click(byTestId(c, 'mkt-gate-start-now')!.querySelector('input'));
    expect(text(c, 'mkt-gate-topups-now')).toBe(most(6));
    await click(byTestId(c, 'mkt-gate-start-next')!.querySelector('input'));
    expect(text(c, 'mkt-gate-topups-now')).toBe(most(5));
  });

  it('says what a limit saved with a funding of the next epoch lets the running epoch\'s own budgets add', async () => {
    // The running epoch holds 100 TRAC with top-ups off; epoch 665 is funded at 1 TRAC, saving the plan with them on at 1 times.
    nextUnfundedNode(hundredRunning);
    const c = await render(plans());
    await fundNextToConfirm(c, '1', '1');
    expect(text(c, 'mkt-gate-topups')).toBe('If a budget runs low, the node tops it up from the buyer wallet, adding up to 1 times its value per epoch. With top-ups, an epoch costs at most 2 TRAC instead of 1 TRAC.');
    expect(text(c, 'mkt-gate-topups-now')).toBe('The limit applies from now, epoch 664 included. Epoch 664 can cost up to 100 TRAC more in top-ups.');
    // A funding pays for its own epoch alone: nothing is offered to add to the running one.
    expect(byTestId(c, 'mkt-gate-start-now')).toBeNull();
  });

  it('names the source the running epoch\'s top-ups come from, at its discount, when the next epoch\'s funding is paid from another', async () => {
    nextUnfundedNode((method, _url, body) => {
      if (method !== 'GET') return;
      if (Array.isArray(body.subscriptions)) {
        for (const s of body.subscriptions as Json[]) if (s.epoch === 664) s.source = { kind: 'account', accountId: '7', discountBps: 1_000 };
      }
      // 1 TRAC of the 3 one budget may get already added.
      if (Array.isArray(body.services) && body.topUps) budget(body.topUps as Json & { services: Json[] }, FIXTURE_IDS.qwen14b, { toppedUp: 1 });
    });
    const c = await render(plans());
    await fundNextToConfirm(c, '5');
    expect(text(c, 'mkt-gate-source')).toContain('Epoch 665, paid from the buyer wallet');
    // The running epoch's own 5 TRAC at 1 times, less the 1 TRAC added, from account 7 at 10% off.
    expect(text(c, 'mkt-gate-topups-now')).toBe('The limit applies from now, epoch 664 included, whose top-ups come from account 7. Epoch 664 can cost up to 3.6 TRAC more in top-ups.');
  });
});
