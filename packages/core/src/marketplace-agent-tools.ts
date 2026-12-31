/**
 * The marketplace tools of an agent connected to a DKG node (OT-RFC-27), shared by the tool surfaces that offer
 * them, the MCP server and the OpenClaw adapter: each tool's name, description and parameters, the node request it
 * makes, and how the node's answer, or its refusal, reads for the agent.
 *
 * The node decides what an agent may do, in its `/api/marketplace/agent` routes: whether agents may buy, how much
 * they may spend on an epoch, where purchases pay from, and the access key their calls are charged to. A purchase is
 * quoted first and bought only with the quote's id; nothing here holds a key or pays by itself.
 */

/** Where the node's agent routes are. */
export const MARKETPLACE_AGENT_ROUTE_PREFIX = '/api/marketplace/agent';

export const MARKETPLACE_AGENT_TOOLS = Object.freeze({
  services: 'dkg_marketplace_services',
  buy: 'dkg_marketplace_buy',
  call: 'dkg_marketplace_call',
  budget: 'dkg_marketplace_budget',
});

const T = MARKETPLACE_AGENT_TOOLS;

export const MARKETPLACE_AGENT_TOOL_DESCRIPTIONS = Object.freeze({
  services:
    'Find services on the DKG marketplace that this node can buy: each one\'s model, its class (inference: a model to '
    + 'call; query: a knowledge query), its price per token and its sellers, and what this node already holds of it: '
    + 'funded this epoch and what is left, funded for the next epoch, in the standing plan. Reading costs nothing.',
  buy:
    'Buy a marketplace service for this node, for one epoch: the next epoch unless the user asked for the running '
    + 'one. Two calls of this tool: (1) without quoteId, the node returns a quote and pays nothing; show the user its '
    + 'notice as it is (the cost, the epoch, and that the money goes to that epoch\'s service pool and is not '
    + 'refunded) and ask for a yes. (2) Only after the user\'s yes, call it again with the same service, valueTrac and '
    + 'epoch, and the quote\'s quoteId: the node pays once; a repeat with that quoteId gets the first answer and never '
    + 'pays twice. Never set userAskedForRunningEpoch unless the user asked in this conversation to pay for the '
    + 'running epoch. The node operator decides whether agents may buy and caps what they spend per epoch; a refusal '
    + 'says what would change it. This never changes the node\'s standing plan.',
  call:
    'Call a model service on the DKG marketplace through this node: a chat completion, paid from this node\'s budget '
    + `for the service in the running epoch. The node calls with its own access key; you never handle one. Buy the `
    + `service first (${T.buy}) when the running epoch has no budget for it. Returns the model's answer, what the call `
    + 'cost, and what the budget has left.',
  budget:
    'Show what this node\'s marketplace budgets have used and have left: for the running epoch, and the next one when '
    + 'it is funded, each service\'s budget, what it used, what calls in flight hold, what is left, and where calls '
    + 'stop; what agents may still spend on purchases; and what the access key for calls through the node has left. '
    + 'Reading costs nothing.',
});

export const MARKETPLACE_AGENT_PARAMETERS = Object.freeze({
  match: 'Words of a model\'s name or a service id to look for; every service on offer when left out.',
  service: `The service: its id (0x and 64 hex digits) or its model's URN, as ${T.services} lists it.`,
  valueTrac: 'The budget to buy for the epoch, in TRAC, such as "5" or "2.5": the amount the user agreed to.',
  epoch: 'The one epoch to buy: "next" (the default), "current" for the epoch running now, or an epoch number.',
  userAskedForRunningEpoch: 'True only when the user asked, in this conversation, to pay for the epoch running now.',
  quoteId: 'The id of the quote the user said yes to. Without it, the tool only quotes, and pays nothing.',
  prompt: 'The question for the model, sent as a user message.',
  messages: 'The conversation for the model, as chat messages { role, content }, in place of or before prompt.',
  system: 'A system message to put first.',
  maxTokens: 'The most tokens the answer may take, 512 by default. A call holds budget for its input and this many tokens until its answer is in.',
});

/** A node request: its method and its route under {@link MARKETPLACE_AGENT_ROUTE_PREFIX}. */
export interface MarketplaceAgentRequest {
  method: 'GET' | 'POST';
  route: string;
  body?: Record<string, unknown>;
}

export interface MarketplaceBuyArgs {
  service: string;
  valueTrac: string;
  epoch?: 'next' | 'current' | number;
  userAskedForRunningEpoch?: boolean;
  quoteId?: string;
}

export interface MarketplaceChatMessage {
  role: string;
  content: string;
}

export interface MarketplaceCallArgs {
  service: string;
  prompt?: string;
  messages?: MarketplaceChatMessage[];
  system?: string;
  maxTokens?: number;
}

export function servicesRequest(args: { match?: string } = {}): MarketplaceAgentRequest {
  const match = args.match?.trim();
  return { method: 'GET', route: `/services${match ? `?match=${encodeURIComponent(match)}` : ''}` };
}

/** A quote, without `quoteId`; the purchase of the quote, with it. */
export function buyRequest(args: MarketplaceBuyArgs): MarketplaceAgentRequest {
  const body = {
    service: args.service, valueTrac: args.valueTrac, epoch: args.epoch ?? 'next', userAskedForRunningEpoch: args.userAskedForRunningEpoch === true,
  };
  return args.quoteId
    ? { method: 'POST', route: '/purchases', body: { ...body, quoteId: args.quoteId } }
    : { method: 'POST', route: '/purchases/preview', body };
}

/** A chat completion of `service`: the system message, the messages, then the prompt as the last user message. */
export function callRequest(args: MarketplaceCallArgs): MarketplaceAgentRequest {
  const messages = [
    ...(args.system ? [{ role: 'system', content: args.system }] : []),
    ...(args.messages ?? []),
    ...(args.prompt ? [{ role: 'user', content: args.prompt }] : []),
  ];
  if (!messages.some((m) => m.role === 'user')) throw new Error('give the model a prompt, or messages with a user message');
  return { method: 'POST', route: '/chat', body: { model: args.service, messages, ...(args.maxTokens !== undefined ? { max_tokens: args.maxTokens } : {}) } };
}

export function budgetRequest(): MarketplaceAgentRequest {
  return { method: 'GET', route: '' };
}

type Json = Record<string, any>;

const objectOf = (value: unknown): Json => (value && typeof value === 'object' && !Array.isArray(value) ? (value as Json) : {});
const listOf = (value: unknown): Json[] => (Array.isArray(value) ? value.map(objectOf) : []);
const iso = (seconds: unknown) => (typeof seconds === 'number' ? new Date(seconds * 1_000).toISOString() : 'an unknown time');
const sourceOf = (source: unknown) => {
  const s = objectOf(source);
  return s.kind === 'account' ? `account ${s.accountId}` : 'the buyer wallet';
};

/** The services on offer, one entry each, with what this node holds of each. */
export function describeServices(answer: unknown): string {
  const view = objectOf(answer);
  const services = listOf(view.services);
  const head = `${services.length} service(s) on offer in epoch ${view.epoch}${view.buying === false ? '; buying by agents is off on this node' : ''}.`;
  return [head, ...services.map((s) => {
    const sellers = listOf(s.sellers).map((o) => `seller ${o.seller} at ${o.pricePerUnitTrac} TRAC${o.nextPricePerUnitTrac ? ` (next epoch ${o.nextPricePerUnitTrac})` : ''}`);
    const plan = s.plan ? `in the plan with ${objectOf(s.plan).valueTrac} TRAC per epoch` : 'not in the plan';
    const now = objectOf(s.thisEpoch).funded ? `funded this epoch, ${objectOf(s.thisEpoch).leftTrac} TRAC left` : 'not funded this epoch';
    const next = objectOf(s.nextEpoch).funded ? `funded for the next epoch with ${objectOf(s.nextEpoch).valueTrac} TRAC` : 'not funded for the next epoch';
    return `- ${s.model} (${s.serviceClass}), ${s.priceMinTrac} to ${s.priceMaxTrac} TRAC per ${s.unit}: ${sellers.join(', ')}.\n`
      + `  Service ${s.serviceId}; ${now}; ${next}; ${plan}.`;
  })].join('\n');
}

/** A quote: its notice to show the user, what it buys, and the refusal it would meet, or how to buy it. */
export function describeQuote(answer: unknown): string {
  const q = objectOf(answer);
  const refusal = objectOf(q.refusal);
  const lines = [
    `Quote ${q.quoteId}: nothing is paid yet.`,
    `Notice for the user: ${q.notice}`,
    `- Service: ${q.model} (${q.serviceId}), ${q.serviceClass}; price cap ${q.maxPricePerUnitTrac} TRAC per unit; sellers: `
      + `${listOf(q.sellers).map((o) => `${o.seller} at ${o.pricePerUnitTrac} TRAC`).join(', ')}.`,
    `- Epoch ${q.epoch}, ${q.running ? 'running now' : 'the next one'}: ${q.kind === 'fund'
      ? 'funds its subscription'
      : `adds to its subscription, which holds ${q.budgetBeforeTrac} TRAC for this service now`}; `
      + `costs ${q.costTrac} TRAC from ${sourceOf(q.source)}.`,
    `- Agents may still spend ${objectOf(q.agentSpending).leftTrac} of ${objectOf(q.agentSpending).maxSpendPerEpochTrac} TRAC on epoch ${q.epoch}.`,
  ];
  lines.push(refusal.code
    ? `The node would refuse this purchase now: ${refusal.code}: ${refusal.detail}`
    : `To buy: show the user the notice and ask for a yes. With it, call ${T.buy} again with the same service, valueTrac and epoch, and quoteId "${q.quoteId}".`);
  return lines.join('\n');
}

/** A purchase made: what it bought and paid, and what the subscription holds now. */
export function describePurchase(answer: unknown): string {
  const p = objectOf(answer);
  const budget = listOf(objectOf(p.subscription).budgets).find((b) => String(b.serviceId).toLowerCase() === String(p.serviceId).toLowerCase());
  return [
    p.repeated
      ? `This purchase was made before; this is its first answer again, and nothing was paid twice.`
      : `Bought: ${p.valueTrac} TRAC for service ${p.serviceId} in epoch ${p.epoch} (${p.kind === 'fund' ? 'funded the subscription' : 'added to the subscription'}), for ${p.costTrac} TRAC.`,
    p.txHash ? `Transaction ${p.txHash} in block ${p.blockNumber}.` : 'The chain shows the purchase.',
    String(p.notice ?? ''),
    ...(budget ? [`Epoch ${p.epoch}'s budget for the service: ${budget.valueTrac} TRAC, ${budget.leftTrac} TRAC left.`] : []),
  ].filter(Boolean).join('\n');
}

/** A chat completion's answer, then what it cost and what the budget has left. */
export function describeCall(answer: unknown): string {
  const a = objectOf(answer);
  const message = objectOf(listOf(a.choices)[0]?.message);
  const market = objectOf(a.marketplace);
  const text = typeof message.content === 'string' && message.content !== '' ? message.content : '(no text)';
  const calls = Array.isArray(message.tool_calls) ? `\nTool calls: ${JSON.stringify(message.tool_calls)}` : '';
  return `${text}${calls}\n\n(${market.units} tokens, ${market.valueTrac} TRAC from the budget; ${market.budgetLeftTrac} TRAC left for this service this epoch; `
    + `call ${market.callId}, seller ${market.seller}.)`;
}

/** The budgets of the running and the next epoch, what agents may spend, and the calls' key. */
export function describeBudget(answer: unknown): string {
  const s = objectOf(answer);
  const subscriptions = listOf(s.subscriptions);
  const lines = [`Epoch ${s.epoch} is running; it ends at ${iso(s.epochEndsAt)}.`];
  for (const epoch of [s.epoch, typeof s.epoch === 'number' ? s.epoch + 1 : undefined]) {
    const sub = subscriptions.find((x) => x.epoch === epoch);
    if (!sub) {
      lines.push(`Epoch ${epoch}: no subscription.`);
      continue;
    }
    lines.push(`Epoch ${epoch}, from ${sourceOf(sub.source)}:`);
    for (const b of listOf(sub.budgets)) {
      lines.push(`- ${b.model ?? b.serviceId}: ${b.valueTrac} TRAC, ${b.usedTrac} used, ${b.heldTrac} held by calls not yet settled, `
        + `${b.leftTrac} left; calls stop at ${b.softCeilingTrac} used.`);
    }
  }
  const buying = objectOf(s.buying);
  lines.push(buying.enabled
    ? `Purchases by agents: on, up to ${buying.maxSpendPerEpochTrac} TRAC per epoch from ${sourceOf(buying.source)}; `
      + `${listOf(buying.spending).map((x) => `epoch ${x.epoch}: ${x.spentTrac} spent, ${x.leftTrac} left`).join('; ')}.`
    : `Purchases by agents: off. ${buying.refusal ?? ''}`.trim());
  const calls = objectOf(s.calls);
  lines.push(calls.enabled
    ? `Calls through the node: on, charged to access key ${calls.keyId} (${calls.label}): ${calls.leftTrac} of ${calls.budgetTrac} TRAC left.`
    : `Calls through the node: off. ${calls.refusal ?? ''}`.trim());
  return lines.join('\n');
}

/** What the gateway's refusal of a call means for the agent. */
const CALL_HINTS: Readonly<Record<string, string>> = {
  no_subscription: `No budget funds this service in the running epoch; buy it first (${T.buy}), or check ${T.budget}.`,
  soft_ceiling: 'This epoch\'s budget for the service is used up; buy more, or wait for the next epoch.',
  key_budget: 'The access key the node charges calls to has spent its budget; the node operator can name a new key in marketplace.agents.callKey.',
  epoch_ending: 'The epoch is ending; calls resume when the next one starts.',
  no_seller: 'No seller serves this service now; try again later.',
};

/** The node's refusal: its code and the sentence that says what to change, with the new quote when it carries one. */
export function describeRefusal(status: number, body: unknown): string {
  const b = objectOf(body);
  if (typeof b.error === 'string') {
    const text = `${b.code ? `${b.code}: ` : ''}${b.error}`;
    return b.quote ? `${text}\nThe quote as it stands now:\n${describeQuote(b.quote)}` : text;
  }
  const error = objectOf(b.error);
  if (typeof error.message === 'string') {
    const hint = CALL_HINTS[String(error.code)];
    return `${error.code}: ${error.message}${hint ? `. ${hint}` : ''}`;
  }
  return `the node answered ${status}${typeof body === 'string' && body ? `: ${body}` : ''}`;
}
