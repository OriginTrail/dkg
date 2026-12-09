import { isExplicitNodeOperator } from '../../auth.js';
import type { ShareInventorySizeResponseV1 } from '../../share-job-client-paths.js';
import { actorFromRequestContext, type RequestContext } from './context.js';
import { requireContextGraphReadAuthority } from './context-graph-read-authority.js';
import { jsonResponse, validateOptionalSubGraphName, validateRequiredContextGraphId } from '../http-utils.js';

const FIELDS: readonly string[] = ['contextGraphId', 'authorAddress', 'subGraphName'];
const EVM_ADDRESS = /^0x[0-9a-fA-F]{40}$/;

/**
 * How full a graph's signed share inventories are, from their heads alone.
 * Read-only: it never reads inventory rows and never calls an admission path.
 * The node operator, by token or by a configured agent key, may read every author;
 * an agent reads only its own inventories.
 */
export async function handleShareInventory(ctx: RequestContext): Promise<void> {
  const actor = actorFromRequestContext(ctx);
  const operator = isExplicitNodeOperator(actor.authentication);
  if (!operator && !actor.authenticatedAgentAddress) {
    return jsonResponse(ctx.res, 403, { error: 'Authenticated share inventory reads are required.' });
  }
  const raw: Record<string, string> = {};
  for (const [key, value] of ctx.url.searchParams) {
    if (!FIELDS.includes(key) || key in raw) {
      return jsonResponse(ctx.res, 400, { error: 'Invalid or duplicate share inventory parameter.' });
    }
    raw[key] = value;
  }
  if (!validateRequiredContextGraphId(raw.contextGraphId, ctx.res)) return;
  if (!validateOptionalSubGraphName(raw.subGraphName, ctx.res)) return;
  if (raw.authorAddress !== undefined && !EVM_ADDRESS.test(raw.authorAddress)) {
    return jsonResponse(ctx.res, 400, { error: '"authorAddress" must be an EVM address' });
  }
  const own = actor.authenticatedAgentAddress?.toLowerCase();
  const authorAddress = raw.authorAddress?.toLowerCase() ?? (operator ? undefined : own);
  if (!operator && authorAddress !== own) {
    return jsonResponse(ctx.res, 403, { error: 'Not authorized to read this author\'s share inventory.' });
  }
  // As with the operator token at the read gate, an operator needs no graph authority lookup.
  if (!operator && !await requireContextGraphReadAuthority(ctx, raw.contextGraphId)) return;
  const view = await ctx.agent.assertion.readShareInventory({
    contextGraphId: raw.contextGraphId,
    ...(authorAddress === undefined ? {} : { authorAddress }),
    ...(raw.subGraphName === undefined ? {} : { subGraphName: raw.subGraphName }),
  });
  if (view === null) {
    return jsonResponse(ctx.res, 503, { error: 'The share inventory store is not open yet; retry shortly.' });
  }
  const body: ShareInventorySizeResponseV1 = { schemaVersion: 1, contextGraphId: raw.contextGraphId, ...view };
  return jsonResponse(ctx.res, 200, body);
}
