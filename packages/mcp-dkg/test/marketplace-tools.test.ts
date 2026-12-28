/**
 * The marketplace tools over a stub of the node's agent routes: each tool's request, its answer as the agent reads
 * it, and the node's refusals passed through as the node says them.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DkgClient } from '../src/client.js';
import { DkgHttpError } from '../src/http-error.js';
import { registerMarketplaceTools } from '../src/tools/marketplace.js';
import { FakeServer, makeConfig } from './harness.js';

const SERVICE = `0x${'0a'.repeat(32)}`;
const QUOTE_ID = 'ab'.repeat(32);
const quote = {
  quoteId: QUOTE_ID, epoch: 8, running: false, kind: 'fund', serviceId: SERVICE, model: 'urn:test:model:sample', serviceClass: 'inference',
  maxPricePerUnitTrac: '0.1', sellers: [{ seller: 9, pricePerUnitTrac: '0.1' }], budgetBeforeTrac: '0.0', valueTrac: '5.0', costTrac: '5.0',
  source: { kind: 'wallet' }, agentSpending: { maxSpendPerEpochTrac: '20.0', leftTrac: '20.0' }, notice: 'The money goes to epoch 8\'s service pool.',
};

let server: FakeServer;
let node: ReturnType<typeof vi.fn>;

beforeEach(() => {
  server = new FakeServer();
  node = vi.fn();
  registerMarketplaceTools(server.asMcpServer(), { marketplaceAgent: node } as unknown as DkgClient, makeConfig());
});

describe('the marketplace tools', () => {
  it('register four tools: two that only read, and two that spend through the node', () => {
    expect([...server.tools.keys()]).toEqual(['dkg_marketplace_services', 'dkg_marketplace_buy', 'dkg_marketplace_call', 'dkg_marketplace_budget']);
    expect(server.get('dkg_marketplace_services').config.annotations?.readOnlyHint).toBe(true);
    expect(server.get('dkg_marketplace_budget').config.annotations?.readOnlyHint).toBe(true);
    expect(server.get('dkg_marketplace_buy').config.annotations).toMatchObject({ readOnlyHint: false, idempotentHint: true });
    expect(server.get('dkg_marketplace_call').config.annotations?.readOnlyHint).toBe(false);
  });

  it('find the services on offer', async () => {
    node.mockResolvedValueOnce({ epoch: 7, services: [] });
    const result = await server.call('dkg_marketplace_services', { match: 'sample' });
    expect(node).toHaveBeenCalledWith('GET', '/services?match=sample', undefined);
    expect(result).toEqual({ content: [{ type: 'text', text: '0 service(s) on offer in epoch 7.' }], structuredContent: { epoch: 7, services: [] } });
  });

  it('quote without a quoteId, and buy only with one', async () => {
    node.mockResolvedValueOnce(quote);
    const quoted = await server.call('dkg_marketplace_buy', { service: SERVICE, valueTrac: '5' });
    expect(node).toHaveBeenLastCalledWith('POST', '/purchases/preview', { service: SERVICE, valueTrac: '5', epoch: 'next', userAskedForRunningEpoch: false });
    expect(quoted.isError).toBeUndefined();
    expect(quoted.content[0]!.text).toContain(`Quote ${QUOTE_ID}: nothing is paid yet.`);
    expect(quoted.content[0]!.text).toContain(`quoteId "${QUOTE_ID}"`);

    node.mockResolvedValueOnce({ repeated: false, epoch: 8, kind: 'fund', serviceId: SERVICE, valueTrac: '5.0', costTrac: '5.0', txHash: '0xfeed', blockNumber: 3, notice: 'Not refunded.' });
    const bought = await server.call('dkg_marketplace_buy', { service: SERVICE, valueTrac: '5', quoteId: QUOTE_ID });
    expect(node).toHaveBeenLastCalledWith('POST', '/purchases', { service: SERVICE, valueTrac: '5', epoch: 'next', userAskedForRunningEpoch: false, quoteId: QUOTE_ID });
    expect(bought.content[0]!.text).toMatch(/^Bought: 5.0 TRAC for service 0x0a.* in epoch 8 \(funded the subscription\), for 5.0 TRAC.\nTransaction 0xfeed in block 3.\nNot refunded./);

    await expect(server.call('dkg_marketplace_buy', { service: SERVICE, valueTrac: '1e3' })).rejects.toThrow();
    await expect(server.call('dkg_marketplace_buy', { service: SERVICE, valueTrac: '1', quoteId: 'not-a-quote' })).rejects.toThrow();
  });

  it("pass the node's refusal through as the node says it", async () => {
    node.mockRejectedValueOnce(new DkgHttpError(403, { error: 'buying by agents is off on this node; the node operator turns it on', code: 'AgentBuyingOff', retryable: false }, 'POST → 403'));
    expect(await server.call('dkg_marketplace_buy', { service: SERVICE, valueTrac: '5', quoteId: QUOTE_ID })).toEqual({
      content: [{ type: 'text', text: 'AgentBuyingOff: buying by agents is off on this node; the node operator turns it on' }], isError: true,
    });
    node.mockRejectedValueOnce(new TypeError('fetch failed'));
    expect(await server.call('dkg_marketplace_budget')).toEqual({ content: [{ type: 'text', text: 'fetch failed' }], isError: true });
  });

  it('never claim the running epoch was asked, and pass the cap and running-epoch refusals through', async () => {
    node.mockResolvedValueOnce({ ...quote, epoch: 7, running: true, refusal: { code: 'RunningEpochNotAsked', detail: 'epoch 7 is running now; buy the next epoch (8)' } });
    const quoted = await server.call('dkg_marketplace_buy', { service: SERVICE, valueTrac: '5', epoch: 'current' });
    expect(node).toHaveBeenLastCalledWith('POST', '/purchases/preview', { service: SERVICE, valueTrac: '5', epoch: 'current', userAskedForRunningEpoch: false });
    expect(quoted.content[0]!.text).toContain('The node would refuse this purchase now: RunningEpochNotAsked: epoch 7 is running now; buy the next epoch (8)');
    expect(quoted.content[0]!.text).not.toContain('To buy:');
    node.mockRejectedValueOnce(new DkgHttpError(400, { error: 'epoch 7 is running now; buy the next epoch (8)', code: 'RunningEpochNotAsked' }, 'POST → 400'));
    expect(await server.call('dkg_marketplace_buy', { service: SERVICE, valueTrac: '5', epoch: 'current', quoteId: QUOTE_ID })).toEqual({
      content: [{ type: 'text', text: 'RunningEpochNotAsked: epoch 7 is running now; buy the next epoch (8)' }], isError: true,
    });
    node.mockRejectedValueOnce(new DkgHttpError(403, { error: 'agents may spend 15.0 TRAC on epoch 8; buy at most 5.0 TRAC', code: 'AgentSpendCapReached' }, 'POST → 403'));
    expect(await server.call('dkg_marketplace_buy', { service: SERVICE, valueTrac: '10', quoteId: QUOTE_ID })).toEqual({
      content: [{ type: 'text', text: 'AgentSpendCapReached: agents may spend 15.0 TRAC on epoch 8; buy at most 5.0 TRAC' }], isError: true,
    });
  });

  it('call a model through the node, and say what the gateway refused', async () => {
    node.mockResolvedValueOnce({
      choices: [{ message: { role: 'assistant', content: 'A synthetic answer.' } }],
      marketplace: { callId: '0xc0', seller: 9, units: 42, valueTrac: '0.000042', budgetLeftTrac: '4.9' },
    });
    const answer = await server.call('dkg_marketplace_call', { service: 'urn:test:model:sample', prompt: 'synthetic question', maxTokens: 32 });
    expect(node).toHaveBeenLastCalledWith('POST', '/chat', { model: 'urn:test:model:sample', messages: [{ role: 'user', content: 'synthetic question' }], max_tokens: 32 });
    expect(answer.content[0]!.text).toMatch(/^A synthetic answer.\n\n\(42 tokens/);

    node.mockRejectedValueOnce(new DkgHttpError(402, { error: { code: 'no_subscription', message: 'no subscription funds this service in this epoch' } }, 'POST → 402'));
    const refused = await server.call('dkg_marketplace_call', { service: SERVICE, prompt: 'synthetic question' });
    expect(refused.isError).toBe(true);
    expect(refused.content[0]!.text).toMatch(/^no_subscription: .* buy it first \(dkg_marketplace_buy\)/);

    node.mockClear();
    expect(await server.call('dkg_marketplace_call', { service: SERVICE, system: 'be brief' })).toMatchObject({ isError: true, content: [{ text: expect.stringMatching(/a prompt, or messages/) }] });
    expect(node).not.toHaveBeenCalled();
  });

  it('read the budgets', async () => {
    node.mockResolvedValueOnce({ epoch: 8, subscriptions: [], buying: { enabled: false }, calls: { enabled: false } });
    const result = await server.call('dkg_marketplace_budget');
    expect(node).toHaveBeenCalledWith('GET', '', undefined);
    expect(result.content[0]!.text).toContain('Epoch 8: no subscription.');
  });
});
