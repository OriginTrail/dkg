import { contextGraphBelongsToAgent } from '@origintrail-official/dkg-core';
import { normalizeContextGraphId, type DkgClient, type ProjectRow } from '../client.js';

/**
 * The one context graph a value names, normalized; '' when the daemon would read
 * every graph instead (an empty id, or its unscoped 'all' sentinel).
 */
export function concreteContextGraphId(value: string | null | undefined): string {
  const id = typeof value === 'string' ? normalizeContextGraphId(value) : '';
  return id === 'all' ? '' : id;
}

export function contextGraphBelongsToCaller(row: ProjectRow, agentDid?: string): boolean {
  return row.isSystem !== true && contextGraphBelongsToAgent(row, agentDid);
}

export function filterContextGraphsForScope(rows: ProjectRow[], scope: 'mine' | 'all', agentDid?: string): ProjectRow[] {
  return scope === 'all' ? rows : rows.filter((row) => contextGraphBelongsToCaller(row, agentDid));
}

/** Resolve legacy curator ownership once per read, using the same authenticated client. */
export async function listContextGraphsForScope(client: DkgClient, scope: 'mine' | 'all'): Promise<ProjectRow[]> {
  const rows = await client.listProjects();
  const needsIdentity = scope === 'mine' && rows.some((row) => row.isSystem !== true
    && row.callerInvolved === undefined && row.curator?.trim());
  const identity = needsIdentity ? await client.getAgentIdentity() : undefined;
  return filterContextGraphsForScope(rows, scope, identity?.agentDid ?? identity?.agentAddress);
}
