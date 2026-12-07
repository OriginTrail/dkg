// SPDX-License-Identifier: Apache-2.0
/**
 * OT-RFC-76 registration rules on ContextGraphs 10.1.0: the publisher list a
 * node registers a graph with, the PCA sponsor check, the PCA owner lookup it
 * shares with the PCA-curated path before 10.1.0, and the capability probe.
 */
import { describe, expect, it, vi } from 'vitest';
import { InvalidContextGraphPublishersError } from '@origintrail-official/dkg-chain';
import {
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

  it('gives an open graph no list unless one is named', async () => {
    await expect(registrationPublishers({ explicit: undefined, curated: false, ...NODE_KEYS })).resolves.toBeUndefined();
    await expect(registrationPublishers({ explicit: [OWNER.toLowerCase()], curated: false })).resolves.toEqual([OWNER]);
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

describe('chainKeepsPublisherLists', () => {
  it('asks a chain with the capability, and answers false for one without', async () => {
    await expect(chainKeepsPublisherLists({ supportsContextGraphPublisherList: async () => true })).resolves.toBe(true);
    await expect(chainKeepsPublisherLists({ supportsContextGraphPublisherList: async () => false })).resolves.toBe(false);
    await expect(chainKeepsPublisherLists({})).resolves.toBe(false);
    await expect(chainKeepsPublisherLists({ supportsContextGraphPublisherList: async () => { throw new Error('rpc down'); } }))
      .rejects.toThrow('rpc down');
  });
});
