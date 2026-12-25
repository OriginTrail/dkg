// SPDX-License-Identifier: Apache-2.0
import { toAgentPeerId } from './DkgMemoryPlugin.js';

/** The tools that read an agent's working memory. OpenClaw runs them without telling them the session. */
const MEMORY_TOOLS = new Set(['memory_search', 'dkg_query', 'dkg_query_catalog_run']);

/** `before_tool_call`: a chat keeps to the memory of its agent. The hook knows the session, the tool only the
 * turn it runs in. When the two don't belong together, `chatAgent` throws and the tool must not run. */
export function refuseMemoryToolOutsideItsTurn(
  event: { toolName?: unknown } | undefined,
  ctx: { sessionKey?: string } | undefined,
  chatAgent: (sessionKey: string | undefined) => unknown,
): { block: true; blockReason: string } | undefined {
  if (typeof event?.toolName !== 'string' || !MEMORY_TOOLS.has(event.toolName)) return undefined;
  try {
    chatAgent(ctx?.sessionKey);
    return undefined;
  } catch {
    return { block: true, blockReason: `${event.toolName} can't tell which agent this chat belongs to. Send the message again.` };
  }
}

/** Why a chat of `chatAgent` may not ask for the memory of `requested`; undefined when it may. */
export function otherAgentInChat(requested: string | undefined, chatAgent: string): string | undefined {
  return requested === undefined || toAgentPeerId(requested).toLowerCase() === chatAgent.toLowerCase() ? undefined
    : `"agent_address" must be this chat's own agent (${chatAgent}). Leave it out to use that agent.`;
}
