/**
 * The marketplace tools over a stub of the node's agent routes: each tool's request with the daemon client's base
 * URL and token, its answer as the agent reads it, and the node's refusals passed through as the node says them.
 */
import { describe, expect, it, vi } from 'vitest';
import { buildMarketplaceTools, type MarketplaceNode } from '../src/tools/marketplace-tools.js';
import type { OpenClawTool } from '../src/types.js';

const SERVICE = `0x${'0a'.repeat(32)}`;
const QUOTE_ID = 'ab'.repeat(32);
const node = (baseUrl = 'http://127.0.0.1:9200', token: string | null = 'node-token'): MarketplaceNode =>
  ({ baseUrl, getAuthToken: () => token ?? undefined } as MarketplaceNode);
const reply = (status: number, body: unknown) => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });

function tools(fetcher: typeof fetch, current: () => MarketplaceNode = () => node()): Map<string, OpenClawTool> {
  return new Map(buildMarketplaceTools(current, fetcher).map((t) => [t.name, t]));
}

describe('the marketplace tools', () => {
  it('ask the node with the client it has at each call, and read the answer', async () => {
    const fetcher = vi.fn(async () => reply(200, { epoch: 7, services: [] }));
    let current = node();
    const services = tools(fetcher as unknown as typeof fetch, () => current).get('dkg_marketplace_services')!;
    const result = await services.execute('t1', { match: ' sample ' });
    expect(result).toEqual({ content: [{ type: 'text', text: '0 service(s) on offer in epoch 7.' }], details: { epoch: 7, services: [] } });
    const [url, init] = fetcher.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('http://127.0.0.1:9200/api/marketplace/agent/services?match=sample');
    expect(init).toMatchObject({ method: 'GET', headers: { Accept: 'application/json', Authorization: 'Bearer node-token' } });
    expect(init.signal).toBeInstanceOf(AbortSignal);
    current = node('http://127.0.0.1:9300', null);
    await services.execute('t2', {});
    const [second, secondInit] = fetcher.mock.calls[1] as unknown as [string, RequestInit];
    expect(second).toBe('http://127.0.0.1:9300/api/marketplace/agent/services');
    expect(secondInit.headers).not.toHaveProperty('Authorization');
  });

  it('quote without a quoteId, buy only with one, and pass the refusal through as the node says it', async () => {
    const fetcher = vi.fn()
      .mockResolvedValueOnce(reply(200, { quoteId: QUOTE_ID, epoch: 8, kind: 'fund', notice: 'Not refunded.', sellers: [], agentSpending: {} }))
      .mockResolvedValueOnce(reply(403, { error: 'buying by agents is off on this node; the node operator turns it on', code: 'AgentBuyingOff', retryable: false }));
    const buy = tools(fetcher as unknown as typeof fetch).get('dkg_marketplace_buy')!;
    const quoted = await buy.execute('t1', { service: SERVICE, valueTrac: 5, epoch: 'next' });
    expect(fetcher.mock.calls[0]![0]).toBe('http://127.0.0.1:9200/api/marketplace/agent/purchases/preview');
    expect(JSON.parse(String((fetcher.mock.calls[0]![1] as RequestInit).body))).toEqual({ service: SERVICE, valueTrac: '5', epoch: 'next', userAskedForRunningEpoch: false });
    expect(quoted.content[0]!.text).toContain(`Quote ${QUOTE_ID}: nothing is paid yet.`);

    const refused = await buy.execute('t2', { service: SERVICE, valueTrac: '5', quoteId: QUOTE_ID, userAskedForRunningEpoch: true, epoch: 'current' });
    expect(fetcher.mock.calls[1]![0]).toBe('http://127.0.0.1:9200/api/marketplace/agent/purchases');
    expect(JSON.parse(String((fetcher.mock.calls[1]![1] as RequestInit).body)))
      .toEqual({ service: SERVICE, valueTrac: '5', epoch: 'current', userAskedForRunningEpoch: true, quoteId: QUOTE_ID });
    expect(refused.content[0]!.text).toBe(JSON.stringify({ error: 'AgentBuyingOff: buying by agents is off on this node; the node operator turns it on' }));
    expect(refused.details).toMatchObject({ status: 403, body: { code: 'AgentBuyingOff' } });

    expect(await buy.execute('t3', { service: SERVICE })).toMatchObject({ details: { error: 'service and valueTrac are required' } });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('never claim the running epoch was asked, and pass the cap and running-epoch refusals through', async () => {
    const fetcher = vi.fn()
      .mockResolvedValueOnce(reply(200, { quoteId: QUOTE_ID, epoch: 7, running: true, sellers: [], agentSpending: {}, refusal: { code: 'RunningEpochNotAsked', detail: 'epoch 7 is running now; buy the next epoch (8)' } }))
      .mockResolvedValueOnce(reply(400, { error: 'epoch 7 is running now; buy the next epoch (8)', code: 'RunningEpochNotAsked' }))
      .mockResolvedValueOnce(reply(403, { error: 'agents may spend 15.0 TRAC on epoch 8; buy at most 5.0 TRAC', code: 'AgentSpendCapReached' }));
    const buy = tools(fetcher as unknown as typeof fetch).get('dkg_marketplace_buy')!;
    const quoted = await buy.execute('t1', { service: SERVICE, valueTrac: '5', epoch: 'current', userAskedForRunningEpoch: 'yes' });
    expect(JSON.parse(String((fetcher.mock.calls[0]![1] as RequestInit).body))).toMatchObject({ epoch: 'current', userAskedForRunningEpoch: false });
    expect(quoted.content[0]!.text).toContain('The node would refuse this purchase now: RunningEpochNotAsked: epoch 7 is running now; buy the next epoch (8)');
    const running = await buy.execute('t2', { service: SERVICE, valueTrac: '5', epoch: 'current', quoteId: QUOTE_ID });
    expect(JSON.parse(running.content[0]!.text)).toEqual({ error: 'RunningEpochNotAsked: epoch 7 is running now; buy the next epoch (8)' });
    const over = await buy.execute('t3', { service: SERVICE, valueTrac: '10', quoteId: QUOTE_ID });
    expect(JSON.parse(over.content[0]!.text)).toEqual({ error: 'AgentSpendCapReached: agents may spend 15.0 TRAC on epoch 8; buy at most 5.0 TRAC' });
    expect(over.details).toMatchObject({ status: 403 });
  });

  it("call a model through the node, and say what the gateway refused", async () => {
    const fetcher = vi.fn()
      .mockResolvedValueOnce(reply(200, {
        choices: [{ message: { role: 'assistant', content: 'A synthetic answer.' } }],
        marketplace: { callId: '0xc0', seller: 9, units: 42, valueTrac: '0.000042', budgetLeftTrac: '4.9' },
      }))
      .mockResolvedValueOnce(reply(402, { error: { code: 'no_subscription', message: 'no subscription funds this service in this epoch' } }));
    const call = tools(fetcher as unknown as typeof fetch).get('dkg_marketplace_call')!;
    const answer = await call.execute('t1', { service: 'urn:test:model:sample', messages: [{ role: 'user', content: 'first' }], prompt: 'second', maxTokens: 32 });
    expect(JSON.parse(String((fetcher.mock.calls[0]![1] as RequestInit).body))).toEqual({
      model: 'urn:test:model:sample', max_tokens: 32, messages: [{ role: 'user', content: 'first' }, { role: 'user', content: 'second' }],
    });
    expect(answer.content[0]!.text).toMatch(/^A synthetic answer.\n\n\(42 tokens/);
    const refused = await call.execute('t2', { service: SERVICE, prompt: 'synthetic question', system: 'be brief' });
    expect(JSON.parse(refused.content[0]!.text).error).toMatch(/^no_subscription: .* buy it first \(dkg_marketplace_buy\)/);
    expect(await call.execute('t3', { service: SERVICE, system: 'be brief' })).toMatchObject({ details: { error: expect.stringMatching(/a prompt, or messages/) } });
    expect(await call.execute('t4', {})).toMatchObject({ details: { error: 'service is required' } });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('read the budgets, and say when the node did not answer', async () => {
    const fetcher = vi.fn()
      .mockResolvedValueOnce(reply(200, { epoch: 8, subscriptions: [], buying: { enabled: false }, calls: { enabled: false } }))
      .mockRejectedValueOnce(new TypeError('fetch failed'))
      .mockResolvedValueOnce(reply(500, 'not json'));
    const budget = tools(fetcher as unknown as typeof fetch).get('dkg_marketplace_budget')!;
    expect((await budget.execute('t1', {})).content[0]!.text).toContain('Epoch 8: no subscription.');
    expect(fetcher.mock.calls[0]![0]).toBe('http://127.0.0.1:9200/api/marketplace/agent');
    expect(JSON.parse((await budget.execute('t2', {})).content[0]!.text).error).toMatch(/^the node did not answer \(fetch failed\)\. A purchase may have gone through anyway/);
    expect(JSON.parse((await budget.execute('t3', {})).content[0]!.text).error).toBe('the node answered 500: not json');
  });
});
