/**
 * E2E (#3293): a member's first writes into a public context graph registered
 * on chain by somebody else, with real agents, real libp2p and the real
 * ContextGraphStorage contract on Hardhat. The suite runs once for each form a
 * graph's id can have: `<owner's address>/<name>`, and a plain name.
 *
 * The owner creates and registers the graph and registers a sub-graph. A
 * member and a third node connect to the owner and subscribe as
 * POST /api/context-graph/subscribe does: the chain admits them, they
 * subscribe, and their catch-up job obtains the graph's definition with the
 * chain proof. With the owner's address in the id a connected peer serves the
 * definition (#3264), sub-graphs included; a plain name says nothing about the
 * owner, so its definition comes from the chain alone. Then the member makes
 * the calls POST /api/knowledge-assets and swm/share make (create, write,
 * share), into the root and naming the sub-graph, without creating the
 * sub-graph on its own node first. That used to fail ("Sub-graph ... has not
 * been registered", HTTP 500, and for a plain name CONTEXT_GRAPH_NOT_FOUND)
 * until content of the graph reached the member by sync.
 *
 * Covered here end to end: the write preflight admits the member; its shares
 * reach the owner and the third node; the owner's responder serves its
 * sub-graph registration in the `_meta` pages of the definition and the member
 * registers it with the definition; a sub-graph the member does not hold is
 * found at the owner when the member's first write names it; a sub-graph
 * nobody registered is refused with SUB_GRAPH_NOT_FOUND. The unit counterparts
 * are in registered-public-sub-graph-first-write.test.ts and
 * rfc64-meta-bootstrap-plain-name.test.ts.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ethers } from 'ethers';
import { SUB_GRAPH_NOT_FOUND_CODE } from '@origintrail-official/dkg-publisher';
import { RealChainAgents, connectWithIdentify } from './_helpers/real-chain-agent.js';
import { expectSharedAt, subscribeToPublicGraph, writeAndShare } from './_helpers/public-graph-member.js';
import type { DKGAgent } from '../src/index.js';
import {
  HARDHAT_KEYS,
  createProvider,
  getSharedContext,
  revertSnapshot,
  takeSnapshot,
} from '../../chain/test/evm-test-context.js';
import { mintTokens } from '../../chain/test/hardhat-harness.js';

const NAME = 'http://schema.org/name';
/** A run of this file never collides with another run's graphs. */
const RUN = Date.now().toString(36);
const REPORTS = 'reports';

let fileSnapshot: string;
beforeAll(async () => {
  fileSnapshot = await takeSnapshot();
  // Registering a Context Graph pulls the registration deposit when one is set.
  const { hubAddress } = getSharedContext();
  const registrar = new ethers.Wallet(HARDHAT_KEYS.CORE_OP);
  await mintTokens(createProvider(), hubAddress, HARDHAT_KEYS.DEPLOYER, registrar.address, ethers.parseEther('50000000'));
});
afterAll(async () => {
  await revertSnapshot(fileSnapshot);
});

const FORMS = [
  { form: "the owner's address and a name", idOf: (ownerAddress: string) => `${ownerAddress}/one-graph-${RUN}`, namesOwner: true },
  { form: 'a plain name', idOf: () => `one-plain-graph-${RUN}`, namesOwner: false },
] as const;

async function subGraphNames(agent: DKGAgent, contextGraphId: string): Promise<string[]> {
  return (await agent.listSubGraphs(contextGraphId)).map((subGraph) => subGraph.name).sort();
}

describe.each(FORMS)('E2E: a member\'s first writes into a registered public graph whose id is $form (#3293)', ({ idOf, namesOwner }) => {
  const pool = new RealChainAgents();
  const tempDirs: string[] = [];
  let owner: { agent: DKGAgent; address: string };
  let member: { agent: DKGAgent; address: string };
  let third: { agent: DKGAgent; address: string };
  let contextGraphId: string;
  let onChainId: string;
  let subscribed = false;

  /**
   * An agent as a daemon runs it. The data directory matters: with one, the
   * release default follows a graph through the author catalogs, so a
   * registered graph is catalog-authoritative and gets no legacy durable sync
   * of `_meta`; an agent without one runs in legacy mode and tests another node.
   */
  async function startAgent(name: string, operationalKey: string) {
    const dataDir = await mkdtemp(join(tmpdir(), 'dkg-e2e-3293-'));
    tempDirs.push(dataDir);
    const agent = await pool.create({ name, operationalKey, listenHost: '127.0.0.1', dataDir });
    await agent.start();
    return { agent, address: agent.getDefaultAgentAddress()!.toLowerCase() };
  }

  /** The member's first share under `name`, and its arrival at the owner and at the third node. */
  async function memberShareArrives(name: string, subGraphName?: string) {
    const statement = { subject: `urn:e2e:3293:${name}`, predicate: NAME, object: `"${name}"` };
    await writeAndShare(member.agent, contextGraphId, name, [statement], subGraphName);
    await expectSharedAt(owner.agent, 'the owner', contextGraphId, statement, subGraphName);
    await expectSharedAt(third.agent, 'the third node', contextGraphId, statement, subGraphName);
  }

  afterAll(async () => {
    await pool.stopAll();
    await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  }, 60_000);

  it('the owner registers the graph on chain and a sub-graph; the others subscribe and hold the definition', async () => {
    owner = await startAgent('SubGraphOwner3293', HARDHAT_KEYS.CORE_OP);
    member = await startAgent('SubGraphMember3293', HARDHAT_KEYS.EXTRA1);
    third = await startAgent('SubGraphThird3293', HARDHAT_KEYS.EXTRA3);

    contextGraphId = idOf(owner.address);
    await owner.agent.createContextGraph({
      id: contextGraphId,
      name: 'Sub-graph first write E2E',
      description: '',
      accessPolicy: 0,
      callerAgentAddress: owner.address,
    });
    const registered = await owner.agent.registerContextGraph(contextGraphId, {
      accessPolicy: 0,
      publishPolicy: 1,
      callerAgentAddress: owner.address,
    });
    onChainId = String(registered.onChainId);
    expect(Number(onChainId)).toBeGreaterThan(0);
    await owner.agent.createSubGraph(contextGraphId, REPORTS);
    expect(await subGraphNames(owner.agent, contextGraphId)).toEqual([REPORTS]);

    for (const node of [member, third]) {
      await connectWithIdentify(node.agent, owner.agent);
      const definition = await subscribeToPublicGraph(node.agent, contextGraphId, onChainId);
      // No peer can prove a plain name's definition, and an id that names its owner gets it from a peer.
      expect(definition).not.toBe(namesOwner ? 'chain-attested' : 'fetched');
      // The owner's sub-graph came with the definition.
      if (namesOwner) expect(await subGraphNames(node.agent, contextGraphId)).toEqual([REPORTS]);
    }
    subscribed = true;
  }, 300_000);

  it('the member may write, and its first share into the root reaches the owner and the third node', async () => {
    expect(subscribed, 'not evaluated: the graph was not set up').toBe(true);

    // What the write routes ask first: an unknown graph is refused with CONTEXT_GRAPH_NOT_FOUND.
    await expect(member.agent.probeContextGraphWritePreflight(contextGraphId, { callerAgentAddress: member.address }))
      .resolves.toMatchObject({ storeAvailable: true, exists: true, declarationFound: true, callerAuthorized: true });
    await memberShareArrives(`root-${RUN}`);
  }, 240_000);

  it('the member\'s first share into the owner\'s sub-graph reaches the owner and the third node', async () => {
    expect(subscribed, 'not evaluated: the graph was not set up').toBe(true);

    await memberShareArrives(`report-${RUN}`, REPORTS);

    expect(await subGraphNames(member.agent, contextGraphId)).toEqual([REPORTS]);
  }, 240_000);

  it('a sub-graph the owner registers later is found at the owner on the member\'s first write into it', async () => {
    expect(subscribed, 'not evaluated: the graph was not set up').toBe(true);
    await owner.agent.createSubGraph(contextGraphId, 'drafts');
    expect(await subGraphNames(member.agent, contextGraphId)).toEqual([REPORTS]);

    await memberShareArrives(`draft-${RUN}`, 'drafts');

    expect(await subGraphNames(member.agent, contextGraphId)).toEqual(['drafts', REPORTS]);
  }, 240_000);

  it('a write into a sub-graph nobody registered is refused with SUB_GRAPH_NOT_FOUND', async () => {
    expect(subscribed, 'not evaluated: the graph was not set up').toBe(true);

    // Peers other than the owner may be connected (local discovery), so their number is not fixed.
    await expect(member.agent.assertion.create(contextGraphId, `stray-${RUN}`, { subGraphName: 'nowhere' })).rejects.toMatchObject({
      code: SUB_GRAPH_NOT_FOUND_CODE,
      message: expect.stringMatching(/none of the \d+ peer\(s\) of the context graph asked holds it/),
    });
    expect(await subGraphNames(member.agent, contextGraphId)).toEqual(['drafts', REPORTS]);
  }, 120_000);
});
