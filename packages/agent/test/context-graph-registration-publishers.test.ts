// SPDX-License-Identifier: Apache-2.0
/**
 * OT-RFC-76 registration rules on ContextGraphs 10.1.0: the publisher list a
 * node registers a graph with, the PCA sponsor check, the PCA owner lookup and
 * curator check it shares with the PCA-curated path before 10.1.0, the
 * capability probe, and the wallet a sponsored curated graph's curator is
 * checked against.
 */
import { describe, expect, it, vi } from 'vitest';
import { ethers } from 'ethers';
import {
  InvalidContextGraphPublishersError,
  MockChainAdapter,
  RpcEndpointsExhaustedError,
  type ExternalAuthorSigners,
} from '@origintrail-official/dkg-chain';
import { OxigraphStore } from '@origintrail-official/dkg-storage';
import { DKGAgent } from '../src/index.js';
import { generateCustodialAgent } from '../src/agent-keystore.js';
import { ContextGraphMethods } from '../src/dkg-agent-context-graph.js';
import {
  assertPcaRegistrationCurator,
  assertPcaSponsor,
  chainKeepsPublisherLists,
  lookupPcaOwner,
  registrationPublishers,
} from '../src/context-graph-registration-publishers.js';

const CALLER = '0x8ba1f109551bD432803012645Ac136ddd64DBA72';
const DEFAULT_AGENT = '0x2546BcD3c84621e976D8185a91A922aE77ECEc30';
const FALLBACK = '0xbDA5747bFD65F08deb54cb465eB87D40e51B197E';
const OWNER = '0xdD2FD4581271e230360230F9337D5c0430Bf44C0';
const NODE_KEYS = { callerAgentAddress: CALLER, defaultAgentAddress: DEFAULT_AGENT, fallbackAuthorAddress: async () => FALLBACK };

describe('registrationPublishers', () => {
  it("lists a curated graph's node keys by default, each once", async () => {
    await expect(registrationPublishers({ explicit: undefined, curated: true, ...NODE_KEYS })).resolves.toEqual([CALLER, DEFAULT_AGENT, FALLBACK]);
    await expect(registrationPublishers({
      explicit: undefined, curated: true, defaultAgentAddress: DEFAULT_AGENT.toLowerCase(), fallbackAuthorAddress: async () => DEFAULT_AGENT,
    })).resolves.toEqual([DEFAULT_AGENT]);
  });

  it('leaves out a fallback key it cannot look up, and asks for it only for a default list', async () => {
    await expect(registrationPublishers({
      explicit: undefined, curated: true, callerAgentAddress: CALLER, fallbackAuthorAddress: async () => { throw new Error('rpc down'); },
    })).resolves.toEqual([CALLER]);
    const fallback = vi.fn(async () => FALLBACK);
    await registrationPublishers({ explicit: [OWNER], curated: true, fallbackAuthorAddress: fallback });
    await registrationPublishers({ explicit: undefined, curated: false, fallbackAuthorAddress: fallback });
    await registrationPublishers({ explicit: undefined, curated: true, strictEoaCuratorMatch: true, callerAgentAddress: CALLER, fallbackAuthorAddress: fallback });
    expect(fallback).not.toHaveBeenCalled();
  });

  it('lists only the registering agent under strictEoaCuratorMatch', async () => {
    await expect(registrationPublishers({ explicit: undefined, curated: true, strictEoaCuratorMatch: true, ...NODE_KEYS })).resolves.toEqual([CALLER]);
    await expect(registrationPublishers({
      explicit: undefined, curated: true, strictEoaCuratorMatch: true, defaultAgentAddress: DEFAULT_AGENT, fallbackAuthorAddress: async () => FALLBACK,
    })).resolves.toEqual([DEFAULT_AGENT]);
  });

  it('refuses a curated graph when the node has no key to list', async () => {
    await expect(registrationPublishers({ explicit: undefined, curated: true }))
      .rejects.toThrow(/no author key to list by default/);
    await expect(registrationPublishers({ explicit: undefined, curated: true, callerAgentAddress: 'not-an-address' }))
      .rejects.toThrow(InvalidContextGraphPublishersError);
  });

  it('gives an open graph no list, and refuses one named for it, which the chain would not enforce', async () => {
    await expect(registrationPublishers({ explicit: undefined, curated: false, ...NODE_KEYS })).resolves.toBeUndefined();
    await expect(registrationPublishers({ explicit: [OWNER.toLowerCase()], curated: false }))
      .rejects.toThrow(InvalidContextGraphPublishersError);
    await expect(registrationPublishers({ explicit: [OWNER], curated: false }))
      .rejects.toThrow('A publisher list applies only to curated contribution (publishPolicy 0)');
    await expect(registrationPublishers({ explicit: [], curated: false })).resolves.toEqual([]);
  });

  it('uses a named list as given, once checked', async () => {
    await expect(registrationPublishers({ explicit: [OWNER], curated: true, ...NODE_KEYS })).resolves.toEqual([OWNER]);
    await expect(registrationPublishers({ explicit: [], curated: true, ...NODE_KEYS }))
      .rejects.toThrow('A curated context graph needs at least one publisher.');
    await expect(registrationPublishers({ explicit: [OWNER, OWNER], curated: true }))
      .rejects.toThrow(/Duplicate EVM address in publishers/);
  });
});

describe('lookupPcaOwner', () => {
  it('checksums the owner', async () => {
    await expect(lookupPcaOwner({ getPublishingConvictionAccountOwner: async () => OWNER.toLowerCase() }, 2n)).resolves.toBe(OWNER);
  });

  it('turns a known nonexistent-token revert into a stable error and rethrows anything else', async () => {
    const missing = { getPublishingConvictionAccountOwner: async () => { throw new Error('ERC721NonexistentToken(9)'); } };
    await expect(lookupPcaOwner(missing, 9n)).rejects.toThrow('PCA account 9 does not exist or cannot be looked up: ERC721NonexistentToken(9)');
    const outage = Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
    await expect(lookupPcaOwner({ getPublishingConvictionAccountOwner: async () => { throw outage; } }, 9n)).rejects.toBe(outage);
  });

  it('needs the owner lookup', async () => {
    await expect(lookupPcaOwner({}, 2n)).rejects.toThrow(/requires chain adapter PCA owner lookup support/);
  });
});

describe('assertPcaSponsor', () => {
  const chain = (agentAccountId: bigint) => ({
    getPublishingConvictionAccountOwner: async () => OWNER,
    getConvictionAgentAccountId: vi.fn(async () => agentAccountId),
  });

  it("accepts the PCA's owner, and a wallet registered to that PCA", async () => {
    const owned = chain(0n);
    await expect(assertPcaSponsor(owned, 'cg', 2n, OWNER.toLowerCase())).resolves.toBeUndefined();
    expect(owned.getConvictionAgentAccountId).not.toHaveBeenCalled();
    const agent = chain(2n);
    await expect(assertPcaSponsor(agent, 'cg', 2n, CALLER)).resolves.toBeUndefined();
    expect(agent.getConvictionAgentAccountId).toHaveBeenCalledWith(CALLER, { strict: true });
  });

  it('refuses any other wallet, which would pay the deposit instead', async () => {
    await expect(assertPcaSponsor(chain(3n), 'cg', 2n, CALLER))
      .rejects.toThrow(`Context graph "cg" cannot be sponsored by PCA account 2: chain signer ${CALLER} neither owns it nor is registered to it (registered account: 3)`);
  });

  it('refuses when the signer or the agent lookup is unknown', async () => {
    await expect(assertPcaSponsor(chain(2n), 'cg', 2n, undefined)).rejects.toThrow(/does not expose its registration-tx signer/);
    await expect(assertPcaSponsor({ getPublishingConvictionAccountOwner: async () => OWNER }, 'cg', 2n, CALLER))
      .rejects.toThrow(/requires chain adapter PCA agent lookup support/);
  });
});

describe('assertPcaRegistrationCurator', () => {
  const PAYER = OWNER;
  const local = { operationalSigning: () => ({ external: false, payerAddresses: [PAYER] }) };
  const external = { operationalSigning: () => ({ external: true, payerAddresses: [PAYER] }) };
  const noAgents = new Map();
  const member = generateCustodialAgent('member');
  const agents = new Map([[member.agentAddress, member]]);
  const refused = (curator: string) =>
    `Context graph "cg" cannot be PCA-registered: local curator ${curator} differs from registration chain signer ${PAYER}. ` +
    'The local curator must control the wallet that will own the on-chain Context Graph NFT.';

  it('accepts a curator that sends the registration itself', async () => {
    await expect(assertPcaRegistrationCurator({ config: undefined, chain: local, localAgents: noAgents }, 'cg', PAYER.toLowerCase(), PAYER))
      .resolves.toEqual({ nodeHeldCurator: false, externalAuthorCurator: false });
  });

  it("refuses another local agent, whose registration would use the payer's PCA and hand the payer the NFT", async () => {
    await expect(assertPcaRegistrationCurator({ config: undefined, chain: local, localAgents: agents }, 'cg', member.agentAddress, PAYER))
      .rejects.toThrow(refused(member.agentAddress));
    // A key held on the node, with nodeHeldAuthor off: refused the same way.
    await expect(assertPcaRegistrationCurator({ config: { nodeHeldAuthor: false }, chain: external, localAgents: agents }, 'cg', member.agentAddress, PAYER))
      .rejects.toThrow(refused(member.agentAddress));
  });

  it('accepts a curator that signs no transaction: a key held on the node, or an author key of the external signer', async () => {
    await expect(assertPcaRegistrationCurator({ config: { nodeHeldAuthor: true }, chain: external, localAgents: agents }, 'cg', member.agentAddress, PAYER))
      .resolves.toEqual({ nodeHeldCurator: true, externalAuthorCurator: true });
    const authorSigners = {
      addresses: [CALLER],
      signerFor: async (address: string) => (address === CALLER ? {} : undefined),
    } as unknown as ExternalAuthorSigners;
    await expect(assertPcaRegistrationCurator({ config: { authorSigners }, chain: external, localAgents: noAgents }, 'cg', CALLER, PAYER))
      .resolves.toEqual({ nodeHeldCurator: false, externalAuthorCurator: true });
    // Not one of the signer's author keys, or a node whose wallets sign locally: refused.
    await expect(assertPcaRegistrationCurator({ config: { authorSigners }, chain: external, localAgents: noAgents }, 'cg', DEFAULT_AGENT, PAYER))
      .rejects.toThrow(refused(DEFAULT_AGENT));
    await expect(assertPcaRegistrationCurator({ config: { authorSigners }, chain: local, localAgents: noAgents }, 'cg', CALLER, PAYER))
      .rejects.toThrow(refused(CALLER));
  });
});

describe('chainKeepsPublisherLists', () => {
  it('asks a chain with the capability, and answers false for one without', async () => {
    await expect(chainKeepsPublisherLists({ supportsContextGraphPublisherList: async () => true })).resolves.toBe(true);
    await expect(chainKeepsPublisherLists({ supportsContextGraphPublisherList: async () => false })).resolves.toBe(false);
    await expect(chainKeepsPublisherLists({})).resolves.toBe(false);
    await expect(chainKeepsPublisherLists({ supportsContextGraphPublisherList: async () => { throw new Error('rpc down'); } }))
      .rejects.toThrow('rpc down');
  });
});

describe('creating an open-contribution graph that a PCA pays for', () => {
  function create(chain: unknown) {
    const agent = { store: {}, chain, log: { info: vi.fn() }, contextGraphExists: vi.fn(async () => false) };
    return ContextGraphMethods.prototype.createContextGraph.call(agent as never, {
      id: 'pca-open', name: 'PCA open', publishPolicy: 1, publishAuthorityAccountId: 7n,
    });
  }

  it('fails with the chain error when the chain cannot say whether it keeps publisher lists', async () => {
    // A transport error, which the daemon answers with a retryable 503, rather than a guess either way.
    const outage = new RpcEndpointsExhaustedError('contextGraphs.isAuthorizedAuthor read failed on all configured RPC endpoints');
    await expect(create({ supportsContextGraphPublisherList: async () => { throw outage; } })).rejects.toBe(outage);
  });

  it('refuses it before ContextGraphs 10.1.0, where a PCA is the publish authority of a curated graph', async () => {
    await expect(create({ supportsContextGraphPublisherList: async () => false }))
      .rejects.toThrow('`publishAuthorityAccountId` is only valid with curated publishPolicy (0).');
  });
});

describe('registering a curated graph with a publisher list', () => {
  /** ContextGraphs 10.1.0 on the mock chain, recording what each registration sends. */
  class SponsoringChain extends MockChainAdapter {
    readonly registrations: Array<Parameters<MockChainAdapter['createOnChainContextGraph']>[0]> = [];
    async supportsContextGraphPublisherList(): Promise<boolean> {
      return true;
    }
    override async createOnChainContextGraph(params: Parameters<MockChainAdapter['createOnChainContextGraph']>[0]) {
      this.registrations.push(params);
      return super.createOnChainContextGraph(params);
    }
  }

  it('checks the registration signer and preserves the local curator’s read access without a sponsor', async () => {
    const sender = ethers.Wallet.createRandom().address;
    const chain = new SponsoringChain('mock:31337', sender);
    const agent = await DKGAgent.create({
      name: 'CuratedRegistration', store: new OxigraphStore(), listenHost: '127.0.0.1', listenPort: 0,
      chainAdapter: chain, nodeRole: 'edge', publisherAddress: OWNER,
    });
    await agent.start();
    try {
      const id = 'unsponsored-curator';
      await agent.createContextGraph({ id, name: id, accessPolicy: 1, callerAgentAddress: OWNER });
      const signer = vi.spyOn(agent, 'getRegistrationTxSignerAddress').mockResolvedValue(undefined);
      await expect(agent.registerContextGraph(id, { callerAgentAddress: OWNER, strictEoaCuratorMatch: true }))
        .rejects.toThrow('without the registration transaction signer');
      signer.mockRestore();
      await expect(agent.registerContextGraph(id, { callerAgentAddress: OWNER, strictEoaCuratorMatch: true }))
        .rejects.toThrow(`the configured chain signer is ${sender}`);
      expect(chain.registrations).toHaveLength(0);
      await agent.registerContextGraph(id, { callerAgentAddress: OWNER, publishers: [OWNER] });
      expect(chain.registrations).toMatchObject([{ participantAgents: expect.arrayContaining([OWNER]), publishers: [OWNER] }]);
    } finally {
      await agent.stop().catch(() => {});
    }
  });

  it('refuses a list for a public graph registered with its open default, before sending, and takes it with curated contribution', async () => {
    const chain = new SponsoringChain('mock:31337', OWNER);
    const agent = await DKGAgent.create({
      name: 'PublicGraphList', store: new OxigraphStore(), listenHost: '127.0.0.1', listenPort: 0,
      chainAdapter: chain, nodeRole: 'edge', publisherAddress: OWNER,
    });
    await agent.start();
    try {
      const id = 'public-with-list';
      await agent.createContextGraph({ id, name: id, callerAgentAddress: OWNER });
      await expect(agent.registerContextGraph(id, { callerAgentAddress: OWNER, publishers: [OWNER] }))
        .rejects.toThrow(InvalidContextGraphPublishersError);
      expect(chain.registrations).toHaveLength(0);
      await agent.registerContextGraph(id, { callerAgentAddress: OWNER, publishPolicy: 0, publishers: [OWNER] });
      expect(chain.registrations).toMatchObject([{ publishPolicy: 0, publishers: [OWNER] }]);
    } finally {
      await agent.stop().catch(() => {});
    }
  });

  it('checks the curator against the sending wallet, not a publisher address configured apart from it', async () => {
    const sender = ethers.Wallet.createRandom().address;
    const chain = new SponsoringChain('mock:31337', sender);
    const { accountId } = await chain.createPublishingConvictionAccount(ethers.parseEther('1000'));
    const agent = await DKGAgent.create({
      name: 'SponsoredCurator',
      store: new OxigraphStore(),
      listenHost: '127.0.0.1',
      listenPort: 0,
      chainAdapter: chain,
      nodeRole: 'edge',
      publisherAddress: OWNER,
    });
    await agent.start();
    try {
      // The curator sends the registration and receives the NFT, so strict mode does not refuse it.
      for (const strictEoaCuratorMatch of [true, false]) {
        const id = `sponsored-${strictEoaCuratorMatch}`;
        await agent.createContextGraph({ id, name: id, accessPolicy: 1, callerAgentAddress: sender });
        await agent.registerContextGraph(id, { publishAuthorityAccountId: accountId, callerAgentAddress: sender, strictEoaCuratorMatch });
      }
      expect(chain.registrations).toMatchObject([
        { publishPolicy: 0, publishAuthorityAccountId: accountId, publishers: [sender] },
        { publishPolicy: 0, publishAuthorityAccountId: accountId },
      ]);
    } finally {
      await agent.stop().catch(() => {});
    }
  });
});
