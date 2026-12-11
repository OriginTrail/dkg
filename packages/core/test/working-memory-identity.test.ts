import { describe, expect, it } from 'vitest';
import { canonicalKnowledgeAssetAgentAddress } from '../src/constants.js';
import { resolveWorkingMemoryIdentityAliases, workingMemoryIdentityRule } from '../src/working-memory-identity.js';

const wallet = `0x${'aB'.repeat(20)}`;
const canonical = wallet.toLowerCase();
const peer = '12D3KooWQYhTNQdmr3ArTeUHRYzFg94BKyTkoWBDWez9kSCVe2Xo';
const node = { defaultAgentAddress: wallet, peerId: peer };

describe('working-memory identity boundary', () => {
  it('canonicalizes EVM ownership while retaining the original namespace aliases', () => {
    expect(resolveWorkingMemoryIdentityAliases(node, canonical, canonicalKnowledgeAssetAgentAddress))
      .toEqual({ canonicalAddress: canonical, isDefaultAgentAddress: true, aliases: [peer] });
    expect(resolveWorkingMemoryIdentityAliases(node, peer, canonicalKnowledgeAssetAgentAddress))
      .toEqual({ canonicalAddress: canonical, isDefaultAgentAddress: false, aliases: [wallet] });
  });

  it('keeps peer IDs exact and other wallets outside the default identity', () => {
    const rule = workingMemoryIdentityRule(node);
    const other = `0x${'cd'.repeat(20)}`;
    expect(rule.ownerOf(peer)).toBe(canonical);
    expect(rule.ownerOf(peer.toLowerCase())).not.toBe(canonical);
    expect(rule.ownerOf(other)).toBe(other);
    expect(rule.addressesOf(other)).toEqual([other]);
    expect(rule.addressesOf(peer)).toEqual([]);
    expect(rule.addressesOf(wallet)).toEqual([canonical, peer]);
  });

  it('does not manufacture an alias without a default wallet or for an absent caller', () => {
    expect(resolveWorkingMemoryIdentityAliases(node, undefined, canonicalKnowledgeAssetAgentAddress))
      .toEqual({ canonicalAddress: undefined, isDefaultAgentAddress: false, aliases: undefined });
    expect(workingMemoryIdentityRule({ peerId: peer }).addressesOf(peer)).toEqual([peer]);
    expect(workingMemoryIdentityRule({ defaultAgentAddress: wallet, peerId: canonical }).addressesOf(wallet))
      .toEqual([canonical]);
  });

  it('keeps invalid graph addresses out of read-graph ownership', () => {
    const rule = workingMemoryIdentityRule(node);
    for (const value of ['', 'not/an/address', '.', '..']) {
      expect(rule.ownerOf(value)).toBeUndefined();
      expect(rule.addressesOf(value)).toEqual([]);
    }
  });
});
