// SPDX-License-Identifier: Apache-2.0
/**
 * What the owner of a graph is told about an invitation by node id: whether the
 * node is on the graph's list of node ids now, and the next step when it is not.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Command } from 'commander';
import { ApiClient } from '../src/api-client.js';
import { registerContextGraphCommand } from '../src/commands/context-graph.js';
import { registerOkfCommand } from '../src/commands/okf.js';
import type { RequestContext } from '../src/daemon/routes/context.js';
import { handleContextGraphRoutes } from '../src/daemon/routes/context-graph.js';
import { requestAuthentication } from './_helpers/request-authentication.js';

const runImport = vi.hoisted(() => vi.fn(async () => ({ layer: 'SWM', written: 1, created: 1, shared: 1 })));
vi.mock('../src/okf-lifecycle-importer.js', () => ({ runOkfLifecycleImport: runImport }));

const OWNER = `0x${'11'.repeat(20)}`;
const GRAPH = `${OWNER}/team`;
const PEER = '12D3KooWpeer';
const hint = 'Send its user the invite code.';

async function invite(answerOfNode: () => Promise<unknown>): Promise<{ status: number; body: any }> {
  const answer = { status: 0, text: '' };
  const res = {
    writeHead(status: number) { answer.status = status; return res; },
    setHeader() { return res; },
    end(text?: string) { answer.text = text ?? ''; return res; },
  };
  const url = new URL('http://127.0.0.1/api/context-graph/invite');
  await handleContextGraphRoutes({
    url, path: url.pathname, res, requestAgentAddress: OWNER, authentication: requestAuthentication({ kind: 'agent', agentAddress: OWNER }),
    req: { method: 'POST', url: url.pathname, headers: {}, __dkgPrebufferedBody: Buffer.from(JSON.stringify({ contextGraphId: GRAPH, peerId: PEER })) },
    agent: {
      inviteToContextGraph: answerOfNode, contextGraphExists: async () => true, getContextGraphOnChainId: async () => null,
      listContextGraphs: async () => [{ id: GRAPH, uri: `did:dkg:context-graph:${GRAPH}`, name: 'team', subscribed: true, synced: true }],
      getSubscribedContextGraphs: () => new Map([[GRAPH, { subscribed: true, synced: true, metaSynced: true }]]),
    },
  } as unknown as RequestContext);
  return { status: answer.status, body: JSON.parse(answer.text) };
}

describe('POST /api/context-graph/invite', () => {
  it('says that the node was not listed, and the next step', async () => {
    const { status, body } = await invite(async () => ({ nodeListed: false }));
    expect(status, JSON.stringify(body)).toBe(200);
    expect(body).toEqual({ invited: PEER, contextGraphId: GRAPH, nodeListed: false, hint: expect.stringContaining('invite code') });
    expect(body.hint).toContain(`/api/context-graph/${encodeURIComponent(GRAPH)}/add-participant`);
    expect(body.hint).toContain('While the graph is not registered on the chain, it asks to join with the invite code instead');
  });

  it('says that the node is listed, and nothing else', async () => {
    expect(await invite(async () => undefined)).toEqual({ status: 200, body: { invited: PEER, contextGraphId: GRAPH, nodeListed: true } });
  });

  it.each([
    ['Only the context graph creator can manage peer invitations', 403],
    ['Invalid peer ID format: "x"', 400],
  ])('keeps the refusal "%s"', async (message, status) => {
    expect(await invite(async () => { throw new Error(message); })).toEqual({ status, body: { error: message } });
  });
});

describe('the commands that invite a node', () => {
  const lines: string[] = [];
  let bundle: string;
  beforeEach(async () => {
    lines.length = 0;
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => { lines.push(args.map(String).join(' ')); });
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    bundle = await mkdtemp(join(tmpdir(), 'dkg-node-invitation-'));
    await writeFile(join(bundle, 'index.md'), '---\nokf_version: "0.1"\n---\n\n# Root\n');
    await writeFile(join(bundle, 'a.md'), '---\ntype: Thing\ntitle: A\n---\n\nplain body\n');
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(bundle, { recursive: true, force: true });
  });

  const run = async (answer: object, ...args: string[]) => {
    vi.spyOn(ApiClient, 'connect').mockResolvedValue({
      contextGraphExists: async () => ({ exists: true }),
      listContextGraphs: async () => ({ contextGraphs: [{ id: GRAPH, accessPolicy: 'allowList' }] }),
      inviteToContextGraph: async () => ({ invited: PEER, contextGraphId: GRAPH, ...answer }),
    } as unknown as ApiClient);
    const program = new Command().name('dkg').exitOverride();
    registerContextGraphCommand(program);
    registerOkfCommand(program);
    await program.parseAsync(['node', 'dkg', ...args]);
    return lines.join('\n');
  };

  it('"context-graph invite" prints the next step only when the node was not listed', async () => {
    const command = ['context-graph', 'invite', GRAPH, '--peer', PEER];
    expect(await run({ nodeListed: true }, ...command)).not.toContain('Next step');
    expect(await run({ nodeListed: false, hint }, ...command)).toContain(`Next step:     ${hint}`);
  });

  it.each([
    ['listed', { nodeListed: true }, `  invited peer ${PEER}\n`, 1],
    ['listed, as a node on an earlier version answers', {}, `  invited peer ${PEER}\n`, 1],
    ['not listed', { nodeListed: false, hint }, `  invited peer ${PEER}. ${hint}\n`, 0],
  ])('"okf import" says so and counts the peers on the list: %s', async (_what, answer, line, allowlistedPeers) => {
    const said = await run(answer, 'okf', 'import', bundle, '--context-graph-id', GRAPH, '--private', '--allowed-peer', PEER);
    expect(said).toContain(line);
    expect(JSON.parse(said.slice(said.indexOf('{')))).toMatchObject({ mode: 'import', allowlistedPeers });
  });
});
