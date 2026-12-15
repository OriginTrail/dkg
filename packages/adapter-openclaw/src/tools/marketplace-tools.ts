/**
 * Marketplace tool definitions for {@link DkgNodePlugin} (OT-RFC-27): find the services on offer, buy one for this
 * node, call a model service through the node, and read what the budgets have left. Thin over the node's
 * `/api/marketplace/agent` routes, which hold every request to what the node operator allows: whether agents may
 * buy, how much they may spend per epoch, and the access key their calls are charged to. The names, descriptions,
 * requests and wording are the MCP server's too (`@origintrail-official/dkg-core/marketplace-agent-tools`).
 *
 * The tools ask the node with the daemon client's base URL and token, read at each call, so a client the plugin
 * replaces is the one they use.
 */
import {
  MARKETPLACE_AGENT_PARAMETERS as P,
  MARKETPLACE_AGENT_ROUTE_PREFIX,
  MARKETPLACE_AGENT_TOOLS as TOOLS,
  MARKETPLACE_AGENT_TOOL_DESCRIPTIONS as DESCRIPTIONS,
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
  type MarketplaceAgentRequest,
  type MarketplaceBuyArgs,
  type MarketplaceCallArgs,
} from '@origintrail-official/dkg-core/marketplace-agent-tools';
import type { DkgDaemonClient } from '../dkg-client.js';
import type { OpenClawTool, OpenClawToolResult } from '../types.js';

/** The node the tools ask: the daemon client's base URL and token. */
export type MarketplaceNode = Pick<DkgDaemonClient, 'baseUrl' | 'getAuthToken'>;

/** How long a read waits; a purchase waits for its transaction, and a call for its seller. */
const READ_TIMEOUT_MS = 30_000;
const WRITE_TIMEOUT_MS = 240_000;

const answered = (text: string, details: unknown): OpenClawToolResult => ({ content: [{ type: 'text', text }], details });
const failed = (error: string, details: Record<string, unknown> = {}): OpenClawToolResult =>
  ({ content: [{ type: 'text', text: JSON.stringify({ error }) }], details: { error, ...details } });

/** Ask the node, and read its answer with `describe`, or its refusal as the node says it. */
async function ask(
  node: () => MarketplaceNode,
  request: MarketplaceAgentRequest,
  describe: (answer: unknown) => string,
  fetcher: typeof fetch,
): Promise<OpenClawToolResult> {
  const client = node();
  const token = client.getAuthToken();
  let res: Response;
  try {
    res = await fetcher(`${client.baseUrl}${MARKETPLACE_AGENT_ROUTE_PREFIX}${request.route}`, {
      method: request.method,
      headers: {
        Accept: 'application/json',
        ...(request.body ? { 'Content-Type': 'application/json' } : {}),
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      ...(request.body ? { body: JSON.stringify(request.body) } : {}),
      signal: AbortSignal.timeout(request.method === 'GET' ? READ_TIMEOUT_MS : WRITE_TIMEOUT_MS),
    });
  } catch (err) {
    return failed(`the node did not answer (${err instanceof Error ? err.message : String(err)}). `
      + 'A purchase may have gone through anyway: buying again with the same quoteId gets its answer and never pays twice.');
  }
  const raw = await res.text().catch(() => '');
  let body: unknown = raw;
  try {
    body = raw ? JSON.parse(raw) : undefined;
  } catch {
    // Not JSON: kept as the text it is.
  }
  return res.ok ? answered(describe(body), body) : failed(describeRefusal(res.status, body), { status: res.status, body });
}

const text = (value: unknown): string | undefined => (typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined);

export function buildMarketplaceTools(node: () => MarketplaceNode, fetcher: typeof fetch = fetch): OpenClawTool[] {
  return [
    {
      name: TOOLS.services,
      description: DESCRIPTIONS.services,
      parameters: { type: 'object', properties: { match: { type: 'string', description: P.match } }, required: [] },
      execute: async (_toolCallId, params) => {
        const match = text(params.match);
        return ask(node, servicesRequest(match ? { match } : {}), describeServices, fetcher);
      },
    },
    {
      name: TOOLS.buy,
      description: DESCRIPTIONS.buy,
      parameters: {
        type: 'object',
        properties: {
          service: { type: 'string', description: P.service },
          valueTrac: { type: 'string', description: P.valueTrac },
          epoch: { type: ['string', 'number'], description: P.epoch },
          userAskedForRunningEpoch: { type: 'boolean', description: P.userAskedForRunningEpoch },
          quoteId: { type: 'string', description: P.quoteId },
        },
        required: ['service', 'valueTrac'],
      },
      execute: async (_toolCallId, params) => {
        const service = text(params.service);
        const valueTrac = typeof params.valueTrac === 'number' ? String(params.valueTrac) : text(params.valueTrac);
        if (!service || !valueTrac) return failed('service and valueTrac are required');
        const epoch = params.epoch === undefined ? undefined : (params.epoch as MarketplaceBuyArgs['epoch']);
        const args: MarketplaceBuyArgs = {
          service, valueTrac,
          ...(epoch !== undefined ? { epoch } : {}),
          ...(params.userAskedForRunningEpoch === true ? { userAskedForRunningEpoch: true } : {}),
          ...(text(params.quoteId) ? { quoteId: text(params.quoteId) } : {}),
        };
        return ask(node, buyRequest(args), args.quoteId ? describePurchase : describeQuote, fetcher);
      },
    },
    {
      name: TOOLS.call,
      description: DESCRIPTIONS.call,
      parameters: {
        type: 'object',
        properties: {
          service: { type: 'string', description: P.service },
          prompt: { type: 'string', description: P.prompt },
          messages: {
            type: 'array',
            description: P.messages,
            items: { type: 'object', properties: { role: { type: 'string' }, content: { type: 'string' } }, required: ['role', 'content'] },
          },
          system: { type: 'string', description: P.system },
          maxTokens: { type: 'number', description: P.maxTokens },
        },
        required: ['service'],
      },
      execute: async (_toolCallId, params) => {
        const service = text(params.service);
        if (!service) return failed('service is required');
        const args: MarketplaceCallArgs = {
          service,
          ...(text(params.prompt) ? { prompt: text(params.prompt) } : {}),
          ...(Array.isArray(params.messages) ? { messages: params.messages as MarketplaceCallArgs['messages'] } : {}),
          ...(text(params.system) ? { system: text(params.system) } : {}),
          ...(typeof params.maxTokens === 'number' ? { maxTokens: params.maxTokens } : {}),
        };
        let request: MarketplaceAgentRequest;
        try {
          request = callRequest(args);
        } catch (err) {
          return failed(err instanceof Error ? err.message : String(err));
        }
        return ask(node, request, describeCall, fetcher);
      },
    },
    {
      name: TOOLS.budget,
      description: DESCRIPTIONS.budget,
      parameters: { type: 'object', properties: {}, required: [] },
      execute: async () => ask(node, budgetRequest(), describeBudget, fetcher),
    },
  ];
}
