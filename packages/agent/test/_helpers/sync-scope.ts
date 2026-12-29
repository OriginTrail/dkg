import { AgentConfigOwner } from '../../src/agent-config-owner.js';
import type { ResolvedDKGAgentConfig } from '../../src/dkg-agent-types.js';

/** The owner that an agent has for what it syncs, at first these graphs. */
export const syncScopeOwner = (...graphs: string[]) => (
  new AgentConfigOwner({ syncContextGraphs: graphs } as unknown as ResolvedDKGAgentConfig));
