/**
 * Marketplace tools (OT-RFC-27): find the services on offer, buy one for this node, call a model service through
 * the node, and read what the budgets have left. Thin over the node's `/api/marketplace/agent` routes, which hold
 * every request to what the node operator allows: whether agents may buy, how much they may spend per epoch, and
 * the access key their calls are charged to. The names, descriptions, requests and wording are shared with the
 * OpenClaw adapter (`@origintrail-official/dkg-core/marketplace-agent-tools`).
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import {
  MARKETPLACE_AGENT_PARAMETERS as P,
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
} from '@origintrail-official/dkg-core/marketplace-agent-tools';
import type { DkgClient } from '../client.js';
import type { DkgConfig } from '../config.js';
import { DkgHttpError } from '../http-error.js';

type ToolResult = {
  content: Array<{ type: 'text'; text: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
};

/** Ask the node, and read its answer with `describe`, or its refusal as the node says it. */
async function ask(client: DkgClient, request: MarketplaceAgentRequest, describe: (answer: unknown) => string): Promise<ToolResult> {
  try {
    const answer = await client.marketplaceAgent(request.method, request.route, request.body);
    return {
      content: [{ type: 'text', text: describe(answer) }],
      ...(answer && typeof answer === 'object' && !Array.isArray(answer) ? { structuredContent: answer as Record<string, unknown> } : {}),
    };
  } catch (e) {
    const text = e instanceof DkgHttpError ? describeRefusal(e.status, e.body) : e instanceof Error ? e.message : String(e);
    return { content: [{ type: 'text', text }], isError: true };
  }
}

const message = z.object({ role: z.enum(['system', 'user', 'assistant']), content: z.string() });

export function registerMarketplaceTools(server: McpServer, client: DkgClient, _config: DkgConfig): void {
  server.registerTool(
    TOOLS.services,
    {
      title: 'Find Marketplace Services',
      description: DESCRIPTIONS.services,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: { match: z.string().trim().max(200).optional().describe(P.match) },
    },
    async ({ match }): Promise<ToolResult> => ask(client, servicesRequest({ ...(match ? { match } : {}) }), describeServices),
  );

  server.registerTool(
    TOOLS.buy,
    {
      title: 'Buy a Marketplace Service',
      description: DESCRIPTIONS.buy,
      // Pays once per quote: a repeat with the same quoteId gets the first answer.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      inputSchema: {
        service: z.string().trim().min(1).describe(P.service),
        valueTrac: z.string().trim().regex(/^\d+(\.\d{1,18})?$/, 'an amount of TRAC, such as 2.5').describe(P.valueTrac),
        epoch: z.union([z.enum(['next', 'current']), z.number().int().positive()]).optional().describe(P.epoch),
        userAskedForRunningEpoch: z.boolean().optional().describe(P.userAskedForRunningEpoch),
        quoteId: z.string().trim().regex(/^[0-9a-f]{64}$/, 'the quoteId of a quote').optional().describe(P.quoteId),
      },
    },
    async (args): Promise<ToolResult> => ask(client, buyRequest(args), args.quoteId ? describePurchase : describeQuote),
  );

  server.registerTool(
    TOOLS.call,
    {
      title: 'Call a Marketplace Model',
      description: DESCRIPTIONS.call,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      inputSchema: {
        service: z.string().trim().min(1).describe(P.service),
        prompt: z.string().min(1).optional().describe(P.prompt),
        messages: z.array(message).max(200).optional().describe(P.messages),
        system: z.string().min(1).optional().describe(P.system),
        maxTokens: z.number().int().positive().max(1_000_000).optional().describe(P.maxTokens),
      },
    },
    async (args): Promise<ToolResult> => {
      let request: MarketplaceAgentRequest;
      try {
        request = callRequest(args);
      } catch (e) {
        return { content: [{ type: 'text', text: e instanceof Error ? e.message : String(e) }], isError: true };
      }
      return ask(client, request, describeCall);
    },
  );

  server.registerTool(
    TOOLS.budget,
    {
      title: 'Marketplace Budget',
      description: DESCRIPTIONS.budget,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: {},
    },
    async (): Promise<ToolResult> => ask(client, budgetRequest(), describeBudget),
  );
}
