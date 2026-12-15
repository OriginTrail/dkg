// SPDX-License-Identifier: Apache-2.0
import { ethers } from 'ethers';
import type { EvmAddressV1 } from '@origintrail-official/dkg-core';

/** Select a principal only from the roster authenticated by this read. */
export function selectCatalogLocalAgent(input: {
  readonly configured?: string;
  readonly agents: readonly { agentAddress: string; mode: string }[];
  readonly defaultAgent?: string;
  readonly approvedAgent?: string;
}, roster: readonly EvmAddressV1[] | null): EvmAddressV1 | null {
  if (roster === null) return null;
  const rosterSet = new Set<EvmAddressV1>();
  for (const address of roster) {
    if (!ethers.isAddress(address) || address === ethers.ZeroAddress) return null;
    rosterSet.add(address.toLowerCase() as EvmAddressV1);
  }
  if (rosterSet.size === 0) return null;
  const configured = input.configured?.toLowerCase();
  if (configured !== undefined) {
    return ethers.isAddress(configured) && rosterSet.has(configured as EvmAddressV1)
      ? configured as EvmAddressV1
      : null;
  }

  const registeredAgents = new Set<EvmAddressV1>();
  const nodeAgents = new Set<EvmAddressV1>();
  for (const { agentAddress, mode } of input.agents) {
    const normalized = agentAddress.toLowerCase();
    if (ethers.isAddress(normalized) && normalized !== ethers.ZeroAddress) {
      registeredAgents.add(normalized as EvmAddressV1);
      // Registration of an external caller stores its public identity and
      // bearer mapping, not custody of its wallet. Counting it here can
      // both invent node membership and deactivate the real local member.
      if (mode === 'custodial') nodeAgents.add(normalized as EvmAddressV1);
    }
  }
  const defaultAgentAddress = input.defaultAgent?.toLowerCase();
  if (
    defaultAgentAddress !== undefined
    && ethers.isAddress(defaultAgentAddress)
    && defaultAgentAddress !== ethers.ZeroAddress
  ) {
    registeredAgents.add(defaultAgentAddress as EvmAddressV1);
    nodeAgents.add(defaultAgentAddress as EvmAddressV1);
  }

  const approvedAgent = input.approvedAgent?.toLowerCase();
  if (
    approvedAgent !== undefined
    && registeredAgents.has(approvedAgent as EvmAddressV1)
    && rosterSet.has(approvedAgent as EvmAddressV1)
  ) return approvedAgent as EvmAddressV1;

  const matching = [...nodeAgents].filter((address) => rosterSet.has(address));
  return matching.length === 1 ? matching[0]! : null;
}
