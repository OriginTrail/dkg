// SPDX-License-Identifier: Apache-2.0
/**
 * A context graph's on-chain registration under OT-RFC-76 (ContextGraphs
 * 10.1.0): a PCA only pays, and each curated graph names its own publishers.
 *
 * From 10.1.0 on, a curated graph binds a Knowledge Asset only when its author
 * is on the graph's publisher list, and a PCA id given at registration only
 * sponsors the graph (the registration-deposit waiver). Before 10.1.0 neither
 * holds: the PCA is the graph's publish authority and there is no list, and
 * `registerContextGraph` keeps that path unchanged.
 */
import { ethers } from 'ethers';
import {
  hasContextGraphPublisherList,
  InvalidContextGraphPublishersError,
  normalizeContextGraphPublishers,
  type ChainAdapter,
  type ExternalAuthorSigners,
} from '@origintrail-official/dkg-chain';
import type { NodeHeldAuthorConfig } from './agent-chain-signer-source.js';
import type { AgentKeyRecord } from './agent-keystore.js';
import { isExternalAuthorCurator, isNodeHeldCurator } from './external-author-curator.js';

/** Whether `chain`'s ContextGraphs keeps publisher lists (10.1.0 on). Rejects when the chain cannot be read. */
export async function chainKeepsPublisherLists(chain: unknown): Promise<boolean> {
  return hasContextGraphPublisherList(chain) && await chain.supportsContextGraphPublisherList();
}

/** Who a node lists by default; see {@link registrationPublishers}. */
export interface RegistrationPublisherKeys {
  /** The agent registering the graph, when the request names one. Registration requires it to be the graph's curator. */
  callerAgentAddress?: string;
  /** The node's default agent. */
  defaultAgentAddress?: string;
  /**
   * The key that authors what the node publishes without naming an agent. Asked
   * only for a default list; a failed lookup leaves it out.
   */
  fallbackAuthorAddress?: () => Promise<string | undefined>;
}

/**
 * The publisher list a node registers a graph with on ContextGraphs >= 10.1.0.
 * A list the caller gives is used as given, once checked. Otherwise a curated
 * graph lists the keys this node authors with: the calling agent (the graph's
 * curator), the node's default agent and the key that signs what the node
 * publishes without naming an agent, each once. With `strictEoaCuratorMatch`,
 * which keeps an agent's graph from defaulting to the node's keys, it lists
 * only the registering agent. Any other author, such as a member whose asset
 * the curator publishes, must be added to the list. An open graph admits every
 * author, so a list named for it is refused, and without one it gets none
 * (`undefined`: create it the old way).
 */
export async function registrationPublishers(input: RegistrationPublisherKeys & {
  explicit: unknown;
  curated: boolean;
  strictEoaCuratorMatch?: boolean;
}): Promise<string[] | undefined> {
  if (input.explicit !== undefined) {
    const given = normalizeContextGraphPublishers(input.explicit);
    if (input.curated && given.length === 0) {
      throw new InvalidContextGraphPublishersError('A curated context graph needs at least one publisher.');
    }
    if (!input.curated && given.length > 0) {
      // An open graph admits every author, so a list registered with it would not be enforced.
      throw new InvalidContextGraphPublishersError(
        'A publisher list applies only to curated contribution (publishPolicy 0); an open graph admits every author. Register the graph as curated, or name no publishers.',
      );
    }
    return given;
  }
  if (!input.curated) return undefined;
  const keys = input.strictEoaCuratorMatch
    ? [input.callerAgentAddress ?? input.defaultAgentAddress]
    : [input.callerAgentAddress, input.defaultAgentAddress, await input.fallbackAuthorAddress?.().catch(() => undefined)];
  const listed = [...new Set(
    keys.filter((key): key is string => typeof key === 'string' && ethers.isAddress(key)).map((key) => ethers.getAddress(key)),
  )];
  if (listed.length === 0) {
    throw new InvalidContextGraphPublishersError(
      'A curated context graph needs a publisher list, and this node has no author key to list by default. Name the publishers.',
    );
  }
  return listed;
}

/** The owner of PCA `accountId`, checksummed. */
export async function lookupPcaOwner(
  chain: Pick<ChainAdapter, 'getPublishingConvictionAccountOwner'>,
  accountId: bigint,
): Promise<string> {
  if (typeof chain.getPublishingConvictionAccountOwner !== 'function') {
    throw new Error('PCA curated context graph registration requires chain adapter PCA owner lookup support.');
  }
  // Translate KNOWN nonexistent-token reverts on the PCA NFT into
  // a stable, caller-input-shaped error so the daemon route can
  // map it cleanly to 404. Anything else (RPC outage, network
  // glitch, adapter-internal failure) is rethrown with its
  // original class/message so the daemon's catch surfaces it as a
  // retriable 500/503 rather than a misleading 404 (Codex review
  // #502-3 follow-up: don't blanket-translate every adapter
  // failure as "does not exist").
  try {
    return ethers.getAddress(await chain.getPublishingConvictionAccountOwner(accountId));
  } catch (lookupErr: any) {
    const lookupMsg = String(lookupErr?.message ?? lookupErr ?? '');
    const errCode = String(lookupErr?.code ?? '');
    // Patterns we recognise as "this PCA token doesn't exist":
    //   - OZ ERC721 custom error (modern: `ERC721NonexistentToken`,
    //     legacy: `ERC721: invalid token ID` / `nonexistent token`).
    //   - The built-in `MockChainAdapter.getPublishingConvictionAccountOwner`
    //     throws `Mock: PCA account <id> does not exist` (production
    //     mock used by SDK callers). Recognized via the broader
    //     `/PCA account \d+ does not exist/` pattern (Codex PR #502
    //     round-6: this matcher used to recognize only the test
    //     double's wording, so the built-in mock path bypassed
    //     normalization).
    //   - The agent-test test double's `No mock PCA owner for
    //     account ...` parity throw.
    //   - ethers v6 surfaces these as `BAD_DATA` / `CALL_EXCEPTION`
    //     with the OZ error name in the message.
    const isNonexistentToken =
      /ERC721NonexistentToken/.test(lookupMsg)
      || /invalid token ID/i.test(lookupMsg)
      || /nonexistent token/i.test(lookupMsg)
      || /PCA account \d+ does not exist/.test(lookupMsg)
      || /No mock PCA owner for account/.test(lookupMsg)
      || (errCode === 'CALL_EXCEPTION' && /ERC721/.test(lookupMsg));
    if (isNonexistentToken) {
      throw new Error(
        `PCA account ${accountId} does not exist or cannot be looked up: ${lookupMsg}`,
      );
    }
    throw lookupErr;
  }
}

/**
 * From ContextGraphs 10.1.0 on, a PCA id only sponsors the graph, and the
 * chain waives the registration deposit only when the wallet sending the
 * registration owns the PCA or is registered to it. Refuse up front
 * otherwise, rather than let the chain charge the deposit the caller asked the
 * PCA to cover. The sponsor gets no right in the graph.
 */
export async function assertPcaSponsor(
  chain: Pick<ChainAdapter, 'getPublishingConvictionAccountOwner' | 'getConvictionAgentAccountId'>,
  contextGraphId: string,
  accountId: bigint,
  registrationSigner: string | undefined,
): Promise<void> {
  const owner = await lookupPcaOwner(chain, accountId);
  const refusal = `Context graph "${contextGraphId}" cannot be sponsored by PCA account ${accountId}`;
  if (!registrationSigner) {
    throw new Error(`${refusal}: the chain adapter does not expose its registration-tx signer, so the deposit waiver cannot be checked.`);
  }
  const signer = ethers.getAddress(registrationSigner);
  if (signer === owner) return;
  if (typeof chain.getConvictionAgentAccountId !== 'function') {
    throw new Error(`${refusal}: checking the deposit waiver requires chain adapter PCA agent lookup support.`);
  }
  const signerAccountId = await chain.getConvictionAgentAccountId(signer, { strict: true });
  if (signerAccountId !== accountId) {
    throw new Error(
      `${refusal}: chain signer ${signer} neither owns it nor is registered to it (registered account: ${signerAccountId}). ` +
        'Only a PCA its sending wallet owns or is registered to waives the registration deposit.',
    );
  }
}

/** What {@link assertPcaRegistrationCurator} reads from the agent. */
export interface PcaRegistrationCuratorContext {
  config: (NodeHeldAuthorConfig & { authorSigners?: ExternalAuthorSigners }) | undefined;
  chain: Pick<ChainAdapter, 'operationalSigning'>;
  localAgents: ReadonlyMap<string, AgentKeyRecord>;
}

/**
 * A PCA covers only a registration that the graph's local curator sends, on
 * every ContextGraphs version: the sending wallet receives the Context Graph
 * NFT and uses up one of the PCA's deposit waivers. A curator that signs no
 * transaction, an author key of the external signer or an agent key held on
 * the node (`nodeHeldAuthor`), is the exception: the node's payer sends for it.
 * Returns which exception applies.
 */
export async function assertPcaRegistrationCurator(
  context: PcaRegistrationCuratorContext,
  contextGraphId: string,
  curator: string,
  registrationSigner: string,
): Promise<{ nodeHeldCurator: boolean; externalAuthorCurator: boolean }> {
  const { config, chain, localAgents } = context;
  const nodeHeldCurator = isNodeHeldCurator(config, chain, localAgents, curator, registrationSigner);
  const externalAuthorCurator = nodeHeldCurator
    || await isExternalAuthorCurator(config?.authorSigners, chain, curator, registrationSigner);
  if (curator.toLowerCase() !== registrationSigner.toLowerCase() && !externalAuthorCurator) {
    throw new Error(
      `Context graph "${contextGraphId}" cannot be PCA-registered: local curator ${curator} differs from registration chain signer ${registrationSigner}. ` +
        'The local curator must control the wallet that will own the on-chain Context Graph NFT.',
    );
  }
  return { nodeHeldCurator, externalAuthorCurator };
}
