// SPDX-License-Identifier: Apache-2.0

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));

// The handover prose says "eleven", but its concrete file:line census names
// fourteen references. The explicit census is the release gate.
const residualCensus = [
  ['packages/publisher/src/workspace-handler.ts', 'workspaceApply', 'this.getContextGraphAgentGateAddresses'],
  ['packages/publisher/src/workspace-handler.ts', 'hostEnvelope', 'this.getContextGraphAgentGateAddresses'],
  ['packages/agent/src/dkg-agent-query.ts', 'readRegistered', 'this.resolveRegisteredContextGraphAuthority'],
  ['packages/agent/src/dkg-agent-query.ts', 'readLocalGate', 'this.getContextGraphAgentGateAddresses'],
  ['packages/agent/src/remote-query-handler.ts', 'remoteQuery', 'agent.isContextGraphPublicOnChain'],
  ['packages/agent/src/dkg-agent-lifecycle.ts', 'joinResume', 'this.resolveContextGraphReadAuthority'],
  ['packages/agent/src/dkg-agent-lifecycle.ts', 'sharedMemoryRead', 'this.resolveContextGraphReadAuthority'],
  ['packages/agent/src/dkg-agent-cg-registry.ts', 'samplingBinding', 'this.readLiveOnChainAccessPolicy'],
  ['packages/agent/src/dkg-agent-join.ts', 'joinPolicyRoster', 'this.getMemberRecoveryRosterSource'],
  ['packages/agent/src/dkg-agent-join.ts', 'joinAdmissionRoster', 'joinAdmissionActiveMembers'],
  ['packages/agent/src/dkg-agent-listed-member-join.ts', 'listedMemberJoin', 'this.readRfc64RegisteredAuthoritySnapshotV1'],
  ['packages/agent/src/dkg-agent-context-graph.ts', 'memberAdd', 'this.resolveRegisteredContextGraphAuthority'],
  ['packages/agent/src/dkg-agent-context-graph.ts', 'memberRemove', 'this.resolveRegisteredContextGraphAuthority'],
] as const;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

describe('Context Graph authority RPC residual-site census', () => {
  it.each([
    ['query-catalog', 'queryCatalog'],
    ['memory', 'memorySearch'],
  ])('%s retains its site through the shared caller-bound gate', (route, site) => {
    const source = readFileSync(`${REPO_ROOT}packages/cli/src/daemon/routes/${route}.ts`, 'utf8');
    expect(source).toContain(`requireContextGraphReadAuthority(ctx, contextGraphId, CG_AUTH_RPC_SITES.${site})`);
    const gate = readFileSync(`${REPO_ROOT}packages/cli/src/daemon/routes/context-graph-read-authority.ts`, 'utf8');
    // Both general and draft authority enter the same site-labelled callback owner.
    // Keep the concrete general resolver check separate from the transport wrapper.
    const general = gate.slice(gate.indexOf('export async function requireContextGraphReadAuthority('),
      gate.indexOf('export async function requireKnowledgeAssetRead('));
    expect(general).toContain('requireReadAuthority(ctx, contextGraphId, site,');
    expect(general).toContain('ctx.agent.resolveContextGraphReadAuthority(id, { callerAgentAddress, signal })');
    expect(gate).toMatch(/withRpcUsageSite\(site, \(\) => resolveAuthority\(/);
  });
  it.each(residualCensus)(
    '%s: %s labels %s',
    (relativePath, site, callee) => {
      const source = readFileSync(`${REPO_ROOT}${relativePath}`, 'utf8');
      expect(source).toMatch(new RegExp(
        `withRpcUsageSite\\(\\s*(?:CG_AUTH_RPC_SITES|CONTEXT_GRAPH_AUTHORITY_RPC_SITES)\\.${site},\\s*\\(\\) => ${escapeRegExp(callee)}\\(`,
      ));
    },
  );
});
