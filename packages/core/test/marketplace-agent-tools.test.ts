/**
 * The marketplace tools shared by an agent's tool surfaces: the requests each tool makes of the node, and how the
 * node's answers and refusals read for the agent, with sample answers in the node API's shapes.
 */
import { describe, expect, it } from 'vitest';
import {
  MARKETPLACE_AGENT_PARAMETERS,
  MARKETPLACE_AGENT_ROUTE_PREFIX,
  MARKETPLACE_AGENT_TOOLS,
  MARKETPLACE_AGENT_TOOL_DESCRIPTIONS,
  budgetRequest,
  buyRequest,
  callRequest,
  describeBudget,
  describeCall,
  describePurchase,
  describeQuote,
  describeRefusal,
  describeServices,
  servicesRequest,
} from '../src/marketplace-agent-tools.js';

const SERVICE = `0x${'0a'.repeat(32)}`;
const quote = {
  quoteId: 'ab'.repeat(32), epoch: 8, running: false, startsAt: 100, endsAt: 200, callsUntil: 170, kind: 'fund',
  subscriptionId: `0x${'0c'.repeat(32)}`, serviceId: SERVICE, model: 'urn:test:model:sample', serviceClass: 'inference',
  maxPricePerUnit: '10', maxPricePerUnitTrac: '0.00000000000000001', sellers: [{ seller: 9, pricePerUnit: '10', pricePerUnitTrac: '0.00000000000000001' }],
  budgetBefore: '0', budgetBeforeTrac: '0.0', value: '5', valueTrac: '5.0', cost: '5', costTrac: '5.0', discountBps: 0,
  source: { kind: 'wallet' }, agentSpending: { maxSpendPerEpochTrac: '20.0', spentTrac: '0.0', leftTrac: '20.0' },
  notice: "This purchase funds this node's subscription for epoch 8.",
};

describe('the tools', () => {
  it('have their names, and say how to buy: a quote first, the next epoch by default, never twice', () => {
    expect(Object.values(MARKETPLACE_AGENT_TOOLS)).toEqual(['dkg_marketplace_services', 'dkg_marketplace_buy', 'dkg_marketplace_call', 'dkg_marketplace_budget']);
    expect(MARKETPLACE_AGENT_ROUTE_PREFIX).toBe('/api/marketplace/agent');
    expect(MARKETPLACE_AGENT_TOOL_DESCRIPTIONS.buy).toMatch(/without quoteId, the node returns a quote and pays nothing/);
    expect(MARKETPLACE_AGENT_TOOL_DESCRIPTIONS.buy).toMatch(/not\s+refunded/);
    expect(MARKETPLACE_AGENT_TOOL_DESCRIPTIONS.buy).toMatch(/Never set userAskedForRunningEpoch unless the user asked/);
    expect(MARKETPLACE_AGENT_TOOL_DESCRIPTIONS.call).toMatch(/you never handle one/);
    expect(MARKETPLACE_AGENT_PARAMETERS.service).toMatch(/dkg_marketplace_services/);
  });
});

describe('the requests', () => {
  it('ask for the services, a quote or its purchase, a call, and the budget', () => {
    expect(servicesRequest()).toEqual({ method: 'GET', route: '/services' });
    expect(servicesRequest({ match: ' a & b ' })).toEqual({ method: 'GET', route: '/services?match=a%20%26%20b' });
    expect(buyRequest({ service: SERVICE, valueTrac: '5' })).toEqual({
      method: 'POST', route: '/purchases/preview', body: { service: SERVICE, valueTrac: '5', epoch: 'next', userAskedForRunningEpoch: false },
    });
    expect(buyRequest({ service: SERVICE, valueTrac: '5', epoch: 'current', userAskedForRunningEpoch: true, quoteId: quote.quoteId })).toEqual({
      method: 'POST', route: '/purchases', body: { service: SERVICE, valueTrac: '5', epoch: 'current', userAskedForRunningEpoch: true, quoteId: quote.quoteId },
    });
    expect(callRequest({ service: 'urn:test:model:sample', system: 'be brief', messages: [{ role: 'user', content: 'first' }], prompt: 'second', maxTokens: 64 })).toEqual({
      method: 'POST', route: '/chat', body: {
        model: 'urn:test:model:sample', max_tokens: 64,
        messages: [{ role: 'system', content: 'be brief' }, { role: 'user', content: 'first' }, { role: 'user', content: 'second' }],
      },
    });
    expect(callRequest({ service: SERVICE, prompt: 'only' }).body).toEqual({ model: SERVICE, messages: [{ role: 'user', content: 'only' }] });
    expect(() => callRequest({ service: SERVICE, system: 'no question' })).toThrow(/a prompt, or messages with a user message/);
    expect(budgetRequest()).toEqual({ method: 'GET', route: '' });
  });
});

describe('the answers, as an agent reads them', () => {
  it('list the services with what the node holds of each', () => {
    const text = describeServices({
      epoch: 7, buying: false, services: [{
        serviceId: SERVICE, model: 'urn:test:model:sample', serviceClass: 'inference', unit: 'token', priceMinTrac: '0.1', priceMaxTrac: '0.2',
        sellers: [{ seller: 9, pricePerUnitTrac: '0.1' }, { seller: 11, pricePerUnitTrac: '0.2', nextPricePerUnitTrac: '0.3' }],
        plan: { valueTrac: '4.0' }, thisEpoch: { funded: true, leftTrac: '1.5' }, nextEpoch: { funded: false },
      }, {
        serviceId: `0x${'0b'.repeat(32)}`, model: 'urn:test:model:other', serviceClass: 'query', unit: 'token', priceMinTrac: '1.0', priceMaxTrac: '1.0',
        sellers: [], plan: null, thisEpoch: { funded: false }, nextEpoch: { funded: true, valueTrac: '2.0' },
      }],
    });
    expect(text).toContain('2 service(s) on offer in epoch 7; buying by agents is off on this node.');
    expect(text).toContain('- urn:test:model:sample (inference), 0.1 to 0.2 TRAC per token: seller 9 at 0.1 TRAC, seller 11 at 0.2 TRAC (next epoch 0.3).');
    expect(text).toContain(`Service ${SERVICE}; funded this epoch, 1.5 TRAC left; not funded for the next epoch; in the plan with 4.0 TRAC per epoch.`);
    expect(text).toContain('not funded this epoch; funded for the next epoch with 2.0 TRAC; not in the plan.');
  });

  it("show a quote's notice and how to buy it, or the refusal it would meet", () => {
    const text = describeQuote(quote);
    expect(text).toContain(`Quote ${quote.quoteId}: nothing is paid yet.`);
    expect(text).toContain(`Notice for the user: ${quote.notice}`);
    expect(text).toContain('- Epoch 8, the next one: funds its subscription; costs 5.0 TRAC from the buyer wallet.');
    expect(text).toContain('- Agents may still spend 20.0 of 20.0 TRAC on epoch 8.');
    expect(text).toContain(`call dkg_marketplace_buy again with the same service, valueTrac and epoch, and quoteId "${quote.quoteId}"`);
    const topUp = describeQuote({ ...quote, running: true, kind: 'top-up', budgetBeforeTrac: '2.0', source: { kind: 'account', accountId: '7' }, refusal: { code: 'AgentBuyingOff', detail: 'buying is off' } });
    expect(topUp).toContain('running now: adds to its subscription, which holds 2.0 TRAC for this service now; costs 5.0 TRAC from account 7.');
    expect(topUp).toContain('The node would refuse this purchase now: AgentBuyingOff: buying is off');
    expect(topUp).not.toContain('To buy:');
  });

  it('say what a purchase bought, and that a repeat paid nothing twice', () => {
    const bought = {
      idempotencyKey: quote.quoteId, repeated: false, epoch: 8, kind: 'fund', subscriptionId: quote.subscriptionId, serviceId: SERVICE,
      valueTrac: '5.0', costTrac: '5.0', txHash: '0xfeed', blockNumber: 12, notice: "5.0 TRAC went to epoch 8's service pool and is not refunded.",
      subscription: { budgets: [{ serviceId: SERVICE.toUpperCase().replace('0X', '0x'), valueTrac: '5.0', leftTrac: '5.0' }] },
    };
    expect(describePurchase(bought)).toBe([
      `Bought: 5.0 TRAC for service ${SERVICE} in epoch 8 (funded the subscription), for 5.0 TRAC.`,
      'Transaction 0xfeed in block 12.',
      bought.notice,
      "Epoch 8's budget for the service: 5.0 TRAC, 5.0 TRAC left.",
    ].join('\n'));
    const again = describePurchase({ ...bought, repeated: true, kind: 'top-up', txHash: null, subscription: null });
    expect(again).toContain('This purchase was made before; this is its first answer again, and nothing was paid twice.');
    expect(again).toContain('The chain shows the purchase.');
    expect(describePurchase({ ...bought, kind: 'top-up' })).toContain('(added to the subscription)');
  });

  it("give a call's answer with what it cost", () => {
    const answer = (message: Record<string, unknown>) => ({
      choices: [{ message }], marketplace: { callId: '0xc0', seller: 9, units: 42, valueTrac: '0.000042', budgetLeftTrac: '4.9' },
    });
    expect(describeCall(answer({ role: 'assistant', content: 'A synthetic answer.' })))
      .toBe('A synthetic answer.\n\n(42 tokens, 0.000042 TRAC from the budget; 4.9 TRAC left for this service this epoch; call 0xc0, seller 9.)');
    expect(describeCall(answer({ role: 'assistant', content: null, tool_calls: [{ id: 't1' }] }))).toMatch(/^\(no text\)\nTool calls: \[\{"id":"t1"\}\]/);
  });

  it("show each budget, what agents may spend, and the calls' key, or why each is off", () => {
    const on = describeBudget({
      epoch: 8, epochEndsAt: 0,
      subscriptions: [{ epoch: 8, source: { kind: 'wallet' }, budgets: [{ serviceId: SERVICE, model: 'urn:test:model:sample', valueTrac: '5.0', usedTrac: '1.0', heldTrac: '0.5', leftTrac: '4.0', softCeilingTrac: '4.75' }] }],
      buying: { enabled: true, maxSpendPerEpochTrac: '20.0', source: { kind: 'wallet' }, spending: [{ epoch: 8, spentTrac: '5.0', leftTrac: '15.0' }, { epoch: 9, spentTrac: '0.0', leftTrac: '20.0' }] },
      calls: { enabled: true, keyId: 'dkgmk_00000000000000aa', label: 'agent calls', leftTrac: '0.9', budgetTrac: '1.0' },
    });
    expect(on.split('\n')).toEqual([
      'Epoch 8 is running; it ends at 1970-01-01T00:00:00.000Z.',
      'Epoch 8, from the buyer wallet:',
      '- urn:test:model:sample: 5.0 TRAC, 1.0 used, 0.5 held by calls not yet settled, 4.0 left; calls stop at 4.75 used.',
      'Epoch 9: no subscription.',
      'Purchases by agents: on, up to 20.0 TRAC per epoch from the buyer wallet; epoch 8: 5.0 spent, 15.0 left; epoch 9: 0.0 spent, 20.0 left.',
      'Calls through the node: on, charged to access key dkgmk_00000000000000aa (agent calls): 0.9 of 1.0 TRAC left.',
    ]);
    const off = describeBudget({ epoch: 8, subscriptions: [], buying: { enabled: false, refusal: 'buying is off' }, calls: { enabled: false } });
    expect(off).toContain('it ends at an unknown time');
    expect(off).toContain('Purchases by agents: off. buying is off');
    expect(off).toContain('Calls through the node: off.');
  });

  it("say the node's refusal and what changes it, with the new quote, and the gateway's with a hint", () => {
    expect(describeRefusal(403, { error: 'buying by agents is off on this node; ...', code: 'AgentBuyingOff' })).toBe('AgentBuyingOff: buying by agents is off on this node; ...');
    const changed = describeRefusal(409, { error: 'the quote changed', code: 'QuoteChanged', quote });
    expect(changed).toMatch(/^QuoteChanged: the quote changed\nThe quote as it stands now:\nQuote /);
    expect(describeRefusal(402, { error: { code: 'no_subscription', message: 'no subscription funds this service in this epoch' } }))
      .toBe('no_subscription: no subscription funds this service in this epoch. No budget funds this service in the running epoch; buy it first (dkg_marketplace_buy), or check dkg_marketplace_budget.');
    expect(describeRefusal(502, { error: { code: 'seller_refused', message: 'the seller refused the call: Busy' } })).toBe('seller_refused: the seller refused the call: Busy');
    expect(describeRefusal(500, 'gone')).toBe('the node answered 500: gone');
    expect(describeRefusal(500, undefined)).toBe('the node answered 500');
  });
});
