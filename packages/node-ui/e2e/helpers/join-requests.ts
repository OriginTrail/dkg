import { expect } from '@playwright/test';
import { devnetApiFetch } from './devnet.js';

/**
 * Joining an invite-only graph with a second node. Node 1, whose screens the browser shows,
 * owns the graph; node 2 asks to join it, the way its own Join dialog does.
 */
const JOINING_NODE = 2;

export interface InviteOnlyGraph { id: string; name: string }
export interface JoiningAgent { address: string; name: string }

const sameAddress = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

async function json<T>(path: string, init: { nodeNum?: number; method?: string; body?: string } = {}): Promise<T> {
  const res = await devnetApiFetch(path, init);
  const text = await res.text();
  if (!res.ok) throw new Error(`node${init.nodeNum ?? 1} ${init.method ?? 'GET'} ${path}: ${res.status} ${text}`);
  return JSON.parse(text) as T;
}

const graphPath = (graphId: string, action: string) => `/api/context-graph/${encodeURIComponent(graphId)}/${action}`;
const identity = (nodeNum: number) => json<{ agentAddress: string; peerId: string }>('/api/agent/identity', { nodeNum });

/** An invite-only graph of node 1's agent, with nobody else on its list. */
export async function createInviteOnlyGraph(name: string): Promise<InviteOnlyGraph> {
  const { agentAddress } = await identity(1);
  const id = `${agentAddress}/${name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`;
  await json('/api/context-graph/create', {
    method: 'POST', body: JSON.stringify({ id, name, accessPolicy: 1, allowedAgents: [agentAddress] }),
  });
  return { id, name };
}

/**
 * Node 2 signs a request to join `graph` as `agentName` and sends it to node 1. Returns once
 * node 1 lists it. Requests of one agent for different graphs don't touch each other, so each
 * test uses a graph and a name of its own.
 */
export async function askToJoin(graph: InviteOnlyGraph, agentName: string): Promise<JoiningAgent> {
  const { peerId } = await identity(1);
  const { delegation } = await json<{ delegation: { agentAddress: string } }>(graphPath(graph.id, 'sign-join'), {
    nodeNum: JOINING_NODE, method: 'POST', body: '{}',
  });
  // A node that has just started can say that its own profile isn't out yet; asking again is right then.
  await expect(async () => {
    const answer = await json<{ status: string }>(graphPath(graph.id, 'request-join'), {
      nodeNum: JOINING_NODE, method: 'POST', body: JSON.stringify({ delegation, curatorPeerId: peerId, agentName }),
    });
    expect(answer.status, 'the request waits for the owner').toBe('pending');
  }).toPass({ timeout: 60_000, intervals: [1000, 2000, 5000] });
  await expect.poll(() => pendingRequestNames(graph.id), {
    message: `node 1 lists the request of ${agentName}`, timeout: 60_000, intervals: [500, 1000, 2000],
  }).toContain(agentName);
  return { address: delegation.agentAddress, name: agentName };
}

/** The names on the requests that wait for a decision on node 1. */
export async function pendingRequestNames(graphId: string): Promise<string[]> {
  const { requests } = await json<{ requests: Array<{ name?: string }> }>(graphPath(graphId, 'join-requests'));
  return requests.map((r) => r.name ?? '');
}

/** Whether node 1 has `address` on the graph's list. The list has to hold its owner, or it wasn't read. */
export async function isAllowed(graphId: string, address: string): Promise<boolean> {
  const [{ allowedAgents }, owner] = [
    await json<{ allowedAgents: string[] }>(graphPath(graphId, 'participants')), await identity(1),
  ];
  expect(allowedAgents.some((a) => sameAddress(a, owner.agentAddress)), `the owner is on the list: ${allowedAgents.join(', ')}`).toBe(true);
  return allowedAgents.some((a) => sameAddress(a, address));
}

/** What node 2 was told about its request for this graph: `join_approved`, `join_rejected`, or null while it waits. */
export async function answerToJoiningNode(graphId: string): Promise<string | null> {
  const { notifications } = await json<{ notifications: Array<{ type: string; contextGraphId?: string }> }>(
    '/api/notifications', { nodeNum: JOINING_NODE },
  );
  const answers = notifications.filter((n) => n.contextGraphId === graphId && /^join_(approved|rejected)$/.test(n.type));
  return answers[0]?.type ?? null;
}
