/**
 * GH#2270 PR-3 — the runner's implementation of the publisher's chain-proof contract.
 *
 * The publisher OWNS the vocabulary (`AsyncLiftChainProofResolution`, `AsyncLiftChainProofLookup`)
 * because it is what dispatches on a verdict. What lives here is the half the union cannot state:
 * the rules that decide when this node is allowed to say a publish is ABSENT, and the chain reads
 * that establish it.
 *
 * It is a module rather than a section of `publisher-runner.ts` because it is policy, not wiring.
 * The runner is the composition root — it builds wallets, stores and handlers and hands them to
 * each other; this is a body of reasoning about proof, with its own invariants, that happens to be
 * consumed there. Keeping it in the runner meant the file that answers "how is the daemon
 * assembled" also had to answer "when may a held job be resent", and the second question is the
 * one with the double-publish at the end of it.
 *
 * THE RULE, in one place: an absence must be ESTABLISHED, never inferred. Every unknown this
 * module can produce collapses to `inconclusive` and never to `not-found` — an RPC error, a wallet
 * with no adapter, an adapter with no publish lookup, a contract address that would not resolve, a
 * chain result the lift mapper rejected, a `null` from a two-state adapter that cannot see the
 * mempool, a nonce that is not provably consumed, and an identity that is not provably absent. The
 * publisher holds forever on `inconclusive`, so anything that leaks in here as `not-found` becomes
 * a resend of a transaction that may be in flight.
 */
import { resolveRecoveryWallet, walletResources, type WalletResources } from './publisher-wallet-index.js';
import { recoveryBinding, type RecoveryBinding } from '@origintrail-official/dkg-publisher';
import { ethers } from 'ethers';
import { withRpcRequestContext, buildKnowledgeAssetUal, isChainRpcTransportError } from '@origintrail-official/dkg-chain';
import type {
  CanonicalFinalizationReceipt,
  ChainAdapter,
  FinalizedChainProofSnapshot,
  OnChainPublishResult,
} from '@origintrail-official/dkg-chain';
import type {
  AsyncLiftChainProofLookup,
  AsyncLiftUpdateChainProofLookup,
  AsyncLiftChainProofResolution,
  AsyncLiftPublisherRecoveryResult,
  CanonicalCreateEvidence,
  LiftJobHex,
} from '@origintrail-official/dkg-publisher';
type LookupAdapter = ChainAdapter & Required<Pick<ChainAdapter, 'resolvePublishTransaction'>>;

/**
 * Can this publisher's chain adapter be asked whether a broadcast tx published?
 *
 * Recovery requires a transaction lookup that distinguishes pending from absent.
 */
export function hasChainPublishLookup(
  chain: ChainAdapter,
): chain is LookupAdapter {
  // r20 (🔴 3815617109) — the capability must name the lookup this lane ACTUALLY calls, which
  // r17 narrowed to the tri-state one: a legacy receipt-only result carries no block hash, so its
  // canonicality cannot be established and it can never support a confirmation. Accepting
  // `resolvePublishByTxHash` here therefore advertised a recovery lane that was guaranteed to
  // answer `inconclusive` forever — the runtime installed both resolvers, admission told clients
  // the job was retryable, and nothing would ever move it. Reporting NO automatic exit is the
  // honest answer for such a node, and it leaves the operator's by-id clear as the stated one.
  return typeof chain.resolvePublishTransaction === 'function';
}

/**
 * GH#2270 PR-3 r22 (🔴 3817363935) — can this adapter settle a job of THIS operation kind, on
 * every outcome the dispatcher can reach for it? The tri-state lookup is necessary and not
 * sufficient: it decides `confirmed` / `pending` / `reverted` / `not-found`, but each kind then
 * needs a different second capability to turn that into a disposition.
 *
 * - a CREATE's `not-found` becomes a release only through the finalized nonce/minted snapshot, so
 *   without `readFinalizedChainProofSnapshot` every tick collapses to `inconclusive` and the job
 *   is held forever behind a `retryable: true` that nothing can honour.
 * - an UPDATE's mined transaction is only recognized through `verifyKAUpdate` gated by
 *   `isReceiptBlockFinalAndCanonical`, and its absence is deliberately inconclusive, so an adapter
 *   missing either method can never settle one.
 *
 * Reporting the capability the adapter actually has is the whole point of the honesty contract:
 * a promise the wiring cannot keep is worse than an honest operator-clear.
 */
export function hasChainRecoveryCapabilityFor(
  chain: ChainAdapter,
  operationKind: 'create' | 'update' | undefined,
): boolean {
  return hasChainPublishLookup(chain) && supportsRecovery(chain, operationKind);
}

function supportsRecovery(chain: LookupAdapter, operationKind: 'create' | 'update' | undefined) {
  if (operationKind === 'create') {
    // r23 (🔴 3817473895) — BOTH outcomes, not just the absence one. r22 checked only the
    // snapshot, so an adapter that could prove a create absent but could not settle a create that
    // MINED was still advertised as capable: the finalizer returns unresolved every pass and the
    // job is held forever behind `retryable: true`. A capability must cover every outcome the
    // dispatcher can reach for that kind, or it is not a capability.
    // r25 (🔴 3820711426) — and the FINALITY gate. A mined create is settled by the canonical
    // receipt behind `isReceiptBlockFinalAndCanonical` (r14), so an adapter missing it stops there
    // forever. r23 named two of the three methods this path needs, which advertised the capability
    // for an adapter whose mined-create branch is guaranteed to return unresolved.
    return typeof chain.readFinalizedChainProofSnapshot === 'function'
      && typeof chain.resolveCanonicalFinalizationReceipt === 'function'
      && typeof chain.isReceiptBlockFinalAndCanonical === 'function';
  }
  // An unmarked record is treated as an update by the same safe fallback the dispatcher uses, so
  // it is held to the update capability rather than being given the weaker create answer.
  // An update needs recognition (verification GATED by finality) and the knowledge-assets contract
  // address the recognition is expressed against; absence is deliberately inconclusive for an
  // update, so there is no second outcome to cover.
  return typeof chain.verifyKAUpdate === 'function'
    && typeof chain.isReceiptBlockFinalAndCanonical === 'function'
    && (typeof chain.getDKGKnowledgeAssetsAddressAtBlock === 'function' || typeof chain.getDKGKnowledgeAssetsAddress === 'function');
}

/**
 * GH#2270 PR-3 r2 — wallet id to the chain adapter that signs for it.
 *
 * The recovery factories used to take the publisher map and reach through each `DKGPublisher` for
 * its `chain` with an `as unknown as { chain?: ChainAdapter }` cast — a private field, read through
 * an assertion the compiler cannot check, in six places. Rename that field and every cast keeps
 * compiling while silently answering `undefined`, which reads as "no chain recovery available" and
 * holds every job forever.
 *
 * The map is built once at the wiring site from `ConfiguredPublisherWallet[]`, where the adapter is
 * a real public field, and capability detection lives beside it.
 */
export type PublisherChainAdapters = ReadonlyMap<string, ChainAdapter>;

// One runtime owns its admission observations. Dispatch always checks live.
export class RecoveryChains {
  readonly #observed = new WeakMap<ChainAdapter, bigint>();

  last(chain: ChainAdapter) {
    return chain.recoveryIdentity ? chain.recoveryIdentity.configuredChainId : this.#observed.get(chain);
  }

  async observe(chain: ChainAdapter, signal?: AbortSignal, expectedChainId?: bigint): Promise<bigint> {
    signal?.throwIfAborted();
    const id = await withRpcRequestContext({ expectedChainId, signal }, () =>
      expectedChainId !== undefined && chain.recoveryIdentity
        ? chain.recoveryIdentity.validate(expectedChainId) : chain.getEvmChainId());
    signal?.throwIfAborted();
    if (!chain.recoveryIdentity) this.#observed.set(chain, id);
    return id;
  }

  /** Optional observations share one short budget, independent of wallet identity reads. */
  async prime(wallets: readonly { chain: ChainAdapter }[], parent?: AbortSignal): Promise<void> {
    parent?.throwIfAborted();
    const controller = new AbortController();
    const signal = parent ? AbortSignal.any([parent, controller.signal]) : controller.signal;
    const timer = setTimeout(() => controller.abort(), 2_000);
    timer.unref?.();
    const interrupted = new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
    try {
      const probes = wallets.filter(({ chain }) => !chain.recoveryIdentity && hasChainPublishLookup(chain))
        .map(({ chain }) => this.observe(chain, signal));
      await Promise.race([Promise.allSettled(probes), interrupted]);
      parent?.throwIfAborted();
    } finally {
      clearTimeout(timer);
      controller.abort();
    }
  }
}

type RecoveryJob = Parameters<typeof recoveryBinding>[0];

/** Once repair has crossed the mutation boundary it must not inherit a read pass deadline. */
export function runRecoveryRepair<T, R>(
  publishers: WalletResources<T>, input: { walletId: string; job: RecoveryJob }, repair: (publisher: T) => R,
): R {
  const binding = recoveryBinding(input.job);
  const target = resolveRecoveryWallet(publishers, input.walletId, binding);
  if (target.status !== 'selected') throw new Error(`No publisher configured for wallet and chain ${input.walletId}`);
  return withRpcRequestContext({
    expectedChainId: target.expectedChainId,
    recoveryLifecycle: 'sealKav10Address' in target.identity ? target.identity.sealKav10Address : undefined,
  }, () => repair(target.value));
}

interface RecoveryWallets {
  signers: WalletResources<ChainAdapter>;
  observations: RecoveryChains;
}
export type RecoveryWalletSource = PublisherChainAdapters | RecoveryWallets;

/** Resolve the UAL address. Only the original receipt field is evidence of its emitter. */
export async function recoveryStorageAddress(chain: ChainAdapter,
  receipt: { knowledgeAssetsContract?: string; blockNumber: number }) {
  if (receipt.knowledgeAssetsContract) return { address: receipt.knowledgeAssetsContract, source: 'receipt' as const };
  try {
    const address = chain.getDKGKnowledgeAssetsAddressAtBlock
      ? await chain.getDKGKnowledgeAssetsAddressAtBlock(receipt.blockNumber)
      : await chain.getDKGKnowledgeAssetsAddress?.();
    return address ? { address, source: 'fallback' as const } : undefined;
  } catch { return undefined; }
}

export function receiptOptions(lookup: AsyncLiftChainProofLookup, options?: { readonly signal?: AbortSignal }) {
  return lookup.sealKav10Address ? { ...options, sealedLifecycleAddress: lookup.sealKav10Address } : options;
}

export function recoveryWallets(signers: WalletResources<ChainAdapter>, observations = new RecoveryChains()): RecoveryWallets {
  return { signers, observations };
}

export function recoverySource(source: RecoveryWalletSource, observations?: RecoveryChains) {
  return 'signers' in source ? source : recoveryWallets(walletResources(source), observations);
}

/** Live validation is required for proof. Repair uses the same binding without inheriting its deadline. */
export async function readRecoveryTarget(source: RecoveryWallets,
  lookup: AsyncLiftChainProofLookup, signal?: AbortSignal, job?: RecoveryJob) {
  const target = resolveRecoveryWallet(source.signers, lookup.walletId, job && recoveryBinding(job), lookup);
  return target.status === 'selected' ? validateRecoveryTarget(source, target, lookup, signal) : target;
}

function selectLookup(source: RecoveryWallets, wallet: string, binding?: RecoveryBinding, lookup?: AsyncLiftChainProofLookup) {
  const target = resolveRecoveryWallet(source.signers, wallet, binding, lookup);
  if (target.status !== 'selected') return target;
  if (!hasChainPublishLookup(target.value)) return { status: 'unavailable', reason: 'publish-lookup-unsupported' } as const;
  return { ...target, value: target.value };
}

async function validateRecoveryTarget<T extends ChainAdapter>(source: RecoveryWallets,
  target: Extract<ReturnType<typeof resolveRecoveryWallet<T>>, { status: 'selected' }>,
  lookup: AsyncLiftChainProofLookup, signal?: AbortSignal) {
  if (signal?.aborted) return { status: 'blocked' } as const;
  const { address, expectedChainId, value: chain } = target;
  if (expectedChainId !== undefined) {
    try {
      if (await source.observations.observe(chain, signal, expectedChainId) !== expectedChainId) return { status: 'blocked' } as const;
    } catch (error) {
      return { status: isTypedRpcTransportFailure(error) ? 'outage' : 'blocked' } as const;
    }
  }
  return { status: 'ready', chain, lookup: { ...lookup, ...target.identity, walletId: address },
    run: <R>(read: () => R) => withRpcRequestContext({ expectedChainId, signal }, read),
  } as const;
}

export function walletRecoveryProbe(adapters: RecoveryWalletSource, observations?: RecoveryChains): import('@origintrail-official/dkg-publisher').RecoveryProbe {
  const source = recoverySource(adapters, observations);
  return (wallet, kind, binding = { kind: 'capability' }) => {
    const selected = selectLookup(source, wallet, binding);
    if (selected.status === 'unavailable') return { available: false, lookupUnavailable: selected.reason };
    if (selected.status === 'blocked') return { available: false };
    const { value: chain } = selected;
    const capable = supportsRecovery(chain, kind);
    if (binding.kind === 'capability') return { available: capable };
    const observed = source.observations.last(chain);
    return { available: capable && (selected.expectedChainId === undefined || observed === undefined
      || observed === selected.expectedChainId) };
  };
}

/**
 * GH#2270 — the runner's implementation of the publisher's chain-proof contract.
 *
 * The VERDICT VOCABULARY is not defined here: `AsyncLiftChainProofResolution` belongs to the
 * publisher, which is what dispatches on it. This module's job is the one rule that union cannot
 * state — that an absence must be ESTABLISHED. Every unknown this side can produce collapses into
 * `inconclusive` and never into `not-found`: an RPC error, a wallet with no publisher, an adapter
 * with no publish lookup, a contract address that would not resolve, a chain result the lift mapper
 * rejected, and — deliberately — a `null` from an adapter offering only the two-state
 * {@link ChainAdapter.resolvePublishByTxHash}, which cannot tell a mempool transaction from an
 * unknown one.
 *
 * The publisher holds forever on `inconclusive`, so an unknown that leaked in here as `not-found`
 * would become a resend of a transaction that may be in flight.
 *
 * PR-3 r1 — and the adapter's own `not-found` is NOT one of those establishings. A transaction
 * lookup is point-in-time and backend-local: a broadcast whose response timed out can be sitting
 * in a mempool this endpoint cannot see, and be mined a minute later. `not-found` is therefore
 * EARNED here, from nonce consumption at finality, or it is downgraded.
 */
export function createChainProofResolver(
  adapters: RecoveryWalletSource, observations?: RecoveryChains,
): (
  lookup: AsyncLiftChainProofLookup,
  options?: { readonly signal?: AbortSignal },
) => Promise<AsyncLiftChainProofResolution> {
  const source = recoverySource(adapters, observations);
  // r21 (🔴 3816664753) — the dispatch DEADLINE has to reach the adapter, not stop at this
  // boundary. r19 gave the publisher an abort signal and proved it against a hand-written
  // resolver; this factory took no options at all, so in the composed system the signal was
  // dropped here and the abandoned RPC kept running while `recover()` moved on. Every adapter
  // read below now carries it, so a cancelled pass actually cancels its work.
  return async (recorded, options) => {
    const selected = selectLookup(source, recorded.walletId, undefined, recorded);
    if (selected.status === 'unavailable') return { status: 'inconclusive', lookupUnavailable: selected.reason };
    if (selected.status === 'blocked') return { status: 'inconclusive' };
    const target = await validateRecoveryTarget(source, selected, recorded, options?.signal);
    if (target.status !== 'ready') return target.status === 'outage'
      ? { status: 'inconclusive', reason: 'rpc-unavailable' } : { status: 'inconclusive' };
    const { lookup, chain } = target;
    return target.run(async (): Promise<AsyncLiftChainProofResolution> => {
      const resolution = await resolvePublishTransactionState(lookup, chain, options);
      // GH#2270 PR-3 r4 — a queued UPDATE's mined transaction carries `KnowledgeAssetUpdated`, not a
      // publish event, so the publish parser reports it `unrecognized` and the job could never
      // resolve. When the lookup says the queued operation WAS an update, ask the update-verification
      // machinery whether this exact transaction installed the exact intended root. PR #2300 r2 —
      // the recovered verdict CARRIES the canonical evidence, so the named finalizer consumes this
      // one verification instead of re-proving it (no shared verifier instance, no memo).
      if (resolution.status === 'unrecognized' && lookup.operationKind === 'update') {
        return resolveCanonicalUpdateRecognition(lookup, chain, options);
      }
      if (resolution.status === 'not-found' && lookup.operationKind === 'update') {
        // Release-by-absence stays CREATE-ONLY, deliberately. A create's identity register is
        // MONOTONE — a token, once minted, never unmints — so "unminted at a finalized block with
        // the nonce consumed" is a proof no later event can invalidate. An update has no such
        // register: any absence statement about it reduces to "the current root is not the intended
        // root", and that observation cannot distinguish "our update never landed" from "it landed
        // and a LATER third-party update superseded it" (nor from "still in flight"). Releasing on
        // it re-signs and re-applies a STALE root over newer state — the ABA hazard. An update whose
        // transaction cannot be proven canonical therefore stays held, with the operator's by-id
        // clear as the exit. (GH#2945 - the chain DID answer "no record", so say that: the reason is
        // observability only and changes no disposition.)
        return { status: 'inconclusive', reason: 'absence-unproven' };
      }
      if (resolution.status === 'not-found') {
        // TWO independent proofs, and both must hold. Nonce consumption settles that the recorded
        // HASH can never mine; the identity check settles that no OTHER transaction performed this
        // publish. Either one alone is a resend waiting to happen.
        //
        // GH#2270 PR-3 r4 — both proofs are observed in ONE adapter snapshot, at ONE finalized
        // block on ONE provider. Read separately they could be served by different endpoints at
        // different heights, and "nonce consumed" (a fresh endpoint) plus "identity unminted" (a
        // lagging endpoint that has not seen the replacement's mint) composes into a release
        // verdict no single chain state ever contained. The DECISION still lives here — the
        // adapter reports atomically-observed facts; policy decides what they establish.
        return await isPublishProvenAbsent(lookup, chain, options)
          ? { status: 'not-found' }
          // GH#2945 - the chain said "no record" but the proof of absence is not established (nonce not
          // provably spent, the pinned identity already minted or unreadable, no identity pinned, or the
          // snapshot unreadable): say so, change nothing else.
          : { status: 'inconclusive', reason: 'absence-unproven' };
      }
      if (resolution.status !== 'confirmed') return resolution;
      const recovery = await mapConfirmedPublishToLiftRecovery(
        lookup,
        resolution.publish,
        resolution.canonicalReceipt,
        chain,
      );
      // The chain confirmed a publish this node cannot turn into recovery evidence
      // (no knowledge-assets contract, or fields the mapper rejects). That is a
      // gap in what we can USE, not a fact about the chain: it must not read as
      // absence.
      return recovery ? { status: 'recovered', recovery } : { status: 'inconclusive' };
    });
  };
}

/**
 * PR #2300 r1 (🟡 3809054830) — the canonically verified facts of ONE queued update, established
 * ONCE and shared by every consumer.
 *
 * The verdict resolver and the named-KA evidence resolver used to each call
 * {@link ChainAdapter.verifyKAUpdate} for the same transaction — genuine policy duplication with
 * drift risk: two call sites deciding "is this mined update OURS" can disagree about the binding
 * rules. This function is the one place that asks, and the one place that binds the answer: the
 * receipt fetched BY our recorded txHash carries an update event for exactly our pinned kaId, the
 * chain-verified new root equals the root our seal intended to install, and the root history at
 * the receipt block attributes it to our signing wallet (all established inside `verifyKAUpdate`;
 * nothing is taken from the job's say-so except which transaction and which root to ask about).
 *
 * PR #2300 r2 (🔴 3809616675) — verified facts are FACTS only past finality: before anything is
 * returned, the receipt's block must be FINAL and CANONICAL, established through the SAME
 * {@link ChainAdapter.isReceiptBlockFinalAndCanonical} primitive the generic mined verdicts use
 * (shared, not duplicated). Every consumer inherits the gate here — the dispatcher's verdict AND
 * the LIVE interrupted lane, which reaches this without any verdict having run. A merely-mined
 * update answers `null`: a non-fact that keeps the job tx-bearing, because a reorg can land the
 * same signed transaction on a chain where it writes a different history. And because nothing
 * unfinalized ever becomes a fact, there is nothing to cache and no stale fact to survive — the
 * round-1 memo (and its shared-instance requirement and eviction policy) is deleted; the verdict
 * now CARRIES the evidence to the finalizer instead (see CanonicalUpdateEvidence).
 */
export interface CanonicalUpdateFacts {
  readonly knowledgeAssetsContract?: string;
  readonly kaId: bigint;
  readonly onChainRoot: LiftJobHex;
  readonly blockNumber: number;
  /** r5 — the verified position in the asset's update history; roots repeat, positions do not. */
  /**
   * r13 (3813797045) — carried as the STRING it is persisted and compared as, so the value crosses
   * every boundary in one representation instead of being re-encoded at each hop.
   */
  readonly merkleRootCount?: string;
  readonly blockHash?: string;
  readonly txIndex?: number;
}

export async function verifyCanonicalUpdateFacts(
  lookup: AsyncLiftUpdateChainProofLookup,
  chain: ChainAdapter | undefined,
  options?: { readonly signal?: AbortSignal },
): Promise<CanonicalUpdateFacts | null> {
  if (!chain?.verifyKAUpdate || !chain.isReceiptBlockFinalAndCanonical) return null;
  if (lookup.publishIdentityKaId === undefined || lookup.intendedUpdateRoot === undefined) {
    return null;
  }
  let kaId: bigint;
  try {
    kaId = BigInt(lookup.publishIdentityKaId);
  } catch {
    return null;
  }
  let verification;
  try {
    verification = await chain.verifyKAUpdate(lookup.txHash, kaId, lookup.walletId, receiptOptions(lookup, options));
  } catch {
    return null;
  }
  if (!verification.verified || !verification.onChainMerkleRoot) return null;
  if (verification.blockNumber === undefined || verification.blockHash === undefined) return null;
  const onChainRoot = asLiftJobHex(ethers.hexlify(verification.onChainMerkleRoot));
  if (!onChainRoot || onChainRoot.toLowerCase() !== lookup.intendedUpdateRoot.toLowerCase()) {
    return null;
  }
  // The finality gate, LAST: only a verified update whose receipt block is final and still
  // canonical is a fact. A gate that answers false — or cannot answer — leaves the job
  // tx-bearing; the next pass asks the chain again from scratch.
  try {
    const finalAndCanonical = await chain.isReceiptBlockFinalAndCanonical({
      txHash: lookup.txHash,
      blockNumber: verification.blockNumber,
      blockHash: verification.blockHash,
    }, options);
    if (!finalAndCanonical) return null;
  } catch {
    return null;
  }
  return {
    kaId,
    onChainRoot,
    blockNumber: verification.blockNumber,
    knowledgeAssetsContract: verification.knowledgeAssetsContract,
    ...(verification.merkleRootCount !== undefined ? { merkleRootCount: verification.merkleRootCount.toString() } : {}),
    blockHash: verification.blockHash,
    ...(verification.txIndex !== undefined ? { txIndex: verification.txIndex } : {}),
  };
}

/**
 * GH#2270 PR-3 r4 — is this mined-but-unrecognized transaction OUR update, canonically? The
 * establishment (finality included) lives in {@link verifyCanonicalUpdateFacts}; this maps the
 * verified facts to the dispatcher's verdict, CARRYING the canonical evidence on it (PR #2300
 * r2) so the named finalizer consumes this one verification. Every gap collapses to
 * `inconclusive` and the job stays held.
 */
async function resolveCanonicalUpdateRecognition(
  lookup: AsyncLiftUpdateChainProofLookup,
  chain: ChainAdapter,
  options?: { readonly signal?: AbortSignal },
): Promise<AsyncLiftChainProofResolution> {
  const facts = await verifyCanonicalUpdateFacts(lookup, chain, options);
  if (!facts) return { status: 'inconclusive' };
  const storage = await recoveryStorageAddress(chain, facts);
  if (!storage) return { status: 'inconclusive' };
  const publisherAddress = asLiftJobHex(lookup.walletId);
  if (!publisherAddress) return { status: 'inconclusive' };
  const blockHash = facts.blockHash ? asLiftJobHex(facts.blockHash) : null;
  return {
    status: 'recovered',
    recovery: {
      inclusion: { txHash: lookup.txHash, blockNumber: facts.blockNumber },
      finalization: {
        mode: 'published',
        txHash: lookup.txHash,
        ual: buildKnowledgeAssetUal(chain.chainId, storage.address, facts.kaId),
        batchId: facts.kaId.toString() as `${bigint}`,
        startKAId: facts.kaId.toString() as `${bigint}`,
        endKAId: facts.kaId.toString() as `${bigint}`,
        publisherAddress,
      },
      canonicalUpdate: {
        ...(storage.source === 'receipt' ? { knowledgeAssetsContract: storage.address } : {}),
        onChainRoot: facts.onChainRoot,
        ...(facts.merkleRootCount !== undefined ? { merkleRootCount: facts.merkleRootCount } : {}),
        ...(blockHash ? { blockHash } : {}),
        ...(facts.txIndex !== undefined ? { txIndex: facts.txIndex } : {}),
      },
    },
  };
}

/**
 * GH#2270 PR-3 r4 — the release-by-absence decision, over ONE pinned snapshot.
 *
 * `true` requires every link at once: a recorded nonce slot (else there is no "can never mine"
 * statement to make), a pinned publish identity (else a re-run would mint a fresh asset with
 * nothing on chain to object), an adapter that can produce the pinned pair, a snapshot it
 * actually produced, a nonce strictly past the recorded slot AT the pinned finalized block
 * (`getTransactionCount` is the NEXT nonce, so equality means the slot is still unspent), and the
 * identity provably NOT minted at that SAME block. Every gap — no capability, a `null` snapshot
 * because no endpoint could serve the pinned pair, a `null` minted classification, a malformed
 * persisted id — answers `false`, and the job keeps its hold and its operator exit.
 */
async function isPublishProvenAbsent(
  lookup: AsyncLiftChainProofLookup,
  chain: ChainAdapter,
  options?: { readonly signal?: AbortSignal },
): Promise<boolean> {
  if (lookup.nonce === undefined) return false;
  if (lookup.publishIdentityKaId === undefined) return false;
  if (!chain?.readFinalizedChainProofSnapshot) return false;
  let kaId: bigint;
  try {
    kaId = BigInt(lookup.publishIdentityKaId);
  } catch {
    return false;
  }
  let snapshot: FinalizedChainProofSnapshot | null;
  try {
    snapshot = await chain.readFinalizedChainProofSnapshot({
      address: lookup.walletId, kaId, ...(lookup.sealKav10Address ? { lifecycleAddress: lookup.sealKav10Address, signedNonce: lookup.nonce } : {}),
    }, options);
  } catch {
    return false;
  }
  if (!snapshot) return false;
  return snapshot.accountNonce > lookup.nonce && snapshot.kaMinted === false;
}

/**
 * The chain lookup for one broadcast job, reported as the chain fact.
 *
 * GH#2270 — the adapter's tri-state {@link ChainAdapter.resolvePublishTransaction}
 * is used when it exists, because it is the only surface that asks the node for
 * the TRANSACTION and can therefore return a `not-found` that means something.
 * An adapter offering only `resolvePublishByTxHash` is not downgraded to a
 * guess: its `null` becomes `inconclusive`, never `not-found`, so an adapter
 * that cannot see the mempool can never authorise a resend.
 */
async function resolvePublishTransactionState(
  lookup: AsyncLiftChainProofLookup,
  chain: LookupAdapter,
  options?: { readonly signal?: AbortSignal },
) {
  try {
    return await chain.resolvePublishTransaction(lookup.txHash, receiptOptions(lookup, options));
  } catch (error) {
    // Transient RPC/provider errors establish nothing — report that rather than
    // crashing the daemon, so the recovery timeout mechanism handles it. When the chain package's own
    // typed transport failure says no endpoint could answer, say so (GH#2945).
    // Any other throw stays unclassified.
    return isTypedRpcTransportFailure(error)
      ? { status: 'inconclusive', reason: 'rpc-unavailable' } as const
      : { status: 'inconclusive' } as const;
  }
}

/** Throw-safe: this runs inside a catch, so a hostile `code` accessor reads as "not classified", never as a rejection. */
function isTypedRpcTransportFailure(error: unknown): boolean {
  try {
    return isChainRpcTransportError(error);
  } catch {
    return false;
  }
}

/** The confirmed publish, mapped to lift recovery evidence, or `null` if this node cannot. */
async function mapConfirmedPublishToLiftRecovery(
  lookup: AsyncLiftChainProofLookup,
  publish: OnChainPublishResult,
  canonicalReceipt: CanonicalFinalizationReceipt | undefined,
  chain: ChainAdapter,
  options?: { readonly signal?: AbortSignal },
): Promise<AsyncLiftPublisherRecoveryResult | null> {
  const carried = lookup.operationKind === 'create' ? canonicalReceipt : undefined;
  const candidate = publish.knowledgeAssetsContract ?? carried?.knowledgeAssetsContract;
  let canonicalCreate = carried && candidate
    ? projectCanonicalCreateEvidence(lookup, publish, carried, chain.chainId, candidate) : null;
  // A mismatched optional receipt must not change the address of the generic recovery.
  const storage = await recoveryStorageAddress(chain, canonicalCreate?.receiptEmitter
    ? { blockNumber: publish.blockNumber, knowledgeAssetsContract: canonicalCreate.receiptEmitter } : publish);
  if (!storage) return null;
  const recovery = mapOnChainPublishResultToLiftRecovery(publish, chain.chainId, storage.address);
  if (!recovery) return null;
  if (carried && !candidate) {
    canonicalCreate = projectCanonicalCreateEvidence(lookup, publish, carried, chain.chainId, storage.address);
  }
  return canonicalCreate
    ? {
        ...recovery,
        inclusion: { ...recovery.inclusion, blockHash: canonicalCreate.blockHash },
        canonicalCreate,
      }
    : recovery;
}

/**
 * Bind a carried CREATE receipt to the exact generic verdict that earned it. A third-party
 * adapter may implement the optional carrier, so every duplicate fact is compared rather than
 * trusting that the two objects came from the same parser. Any inconsistency simply withholds the
 * optimization; the named resolver then performs its established live canonical read.
 */
function projectCanonicalCreateEvidence(
  lookup: AsyncLiftChainProofLookup,
  publish: OnChainPublishResult,
  receipt: CanonicalFinalizationReceipt,
  chainId: string,
  knowledgeAssetsContract: string,
): CanonicalCreateEvidence | null {
  const txHash = asLiftJobHex(receipt.txHash);
  const blockHash = asLiftJobHex(receipt.blockHash);
  const merkleRoot = asLiftJobHex(ethers.hexlify(receipt.merkleRoot));
  const publisherAddress = asLiftJobHex(receipt.publisherAddress);
  const authorAddress = receipt.authorAddress ? asLiftJobHex(receipt.authorAddress) : null;
  const contract = asLiftJobHex(knowledgeAssetsContract);
  const publishMerkleRoot = publish.merkleRoot
    ? asLiftJobHex(ethers.hexlify(publish.merkleRoot))
    : null;
  const sameHex = (left: string, right: string) => left.toLowerCase() === right.toLowerCase();
  if (
    !txHash
    || !blockHash
    || !merkleRoot
    || !publisherAddress
    || !authorAddress
    || !contract
    || !publishMerkleRoot
    || !ethers.isHexString(txHash, 32)
    || !ethers.isHexString(blockHash, 32)
    || !ethers.isHexString(merkleRoot, 32)
    || !ethers.isAddress(publisherAddress)
    || !ethers.isAddress(authorAddress)
    || !ethers.isAddress(contract)
    || !Number.isSafeInteger(receipt.blockNumber)
    || receipt.blockNumber < 0
    || !Number.isSafeInteger(receipt.txIndex)
    || receipt.txIndex < 0
    || !sameHex(txHash, lookup.txHash)
    || !sameHex(txHash, publish.txHash)
    || receipt.blockNumber !== publish.blockNumber
    || (publish.txIndex !== undefined && receipt.txIndex !== publish.txIndex)
    || !sameHex(merkleRoot, publishMerkleRoot)
    || !sameHex(publisherAddress, publish.publisherAddress)
    || !publish.authorAddress
    || !sameHex(authorAddress, publish.authorAddress)
    || receipt.batchId !== publish.batchId
    || receipt.kaId !== (publish.kaId ?? publish.batchId)
    || receipt.startKAId !== (publish.startKAId ?? publish.kaId ?? publish.batchId)
    || receipt.endKAId !== (publish.endKAId ?? publish.kaId ?? publish.batchId)
    || (receipt.knowledgeAssetsContract !== undefined
      && !sameHex(receipt.knowledgeAssetsContract, knowledgeAssetsContract))
    || (publish.knowledgeAssetsContract !== undefined
      && !sameHex(publish.knowledgeAssetsContract, knowledgeAssetsContract))
  ) return null;
  return {
    txHash,
    blockNumber: receipt.blockNumber,
    blockHash,
    txIndex: receipt.txIndex,
    merkleRoot,
    publisherAddress,
    authorAddress,
    batchId: receipt.batchId.toString() as `${bigint}`,
    kaId: receipt.kaId.toString() as `${bigint}`,
    startKAId: receipt.startKAId.toString() as `${bigint}`,
    endKAId: receipt.endKAId.toString() as `${bigint}`,
    knowledgeAssetsContract: contract,
    ...(receipt.knowledgeAssetsContract || publish.knowledgeAssetsContract ? { receiptEmitter: contract } : {}),
    chainId,
  };
}

/** Shared with the runner's canonical-receipt mapper; both narrow the same persisted hex shape. */
export function asLiftJobHex(value: string): LiftJobHex | null {
  return ethers.isHexString(value) ? value as LiftJobHex : null;
}

export function asLiftJobBigInt(value: bigint | undefined): `${bigint}` | undefined {
  return value?.toString() as `${bigint}` | undefined;
}

export function mapOnChainPublishResultToLiftRecovery(
  result: OnChainPublishResult,
  chainId: string,
  knowledgeAssetsContract: string,
): AsyncLiftPublisherRecoveryResult | null {
  const txHash = asLiftJobHex(result.txHash);
  const publisherAddress = asLiftJobHex(result.publisherAddress);
  if (!txHash || !publisherAddress) return null;

  const recoveredKaId = result.kaId ?? result.startKAId ?? result.batchId;
  return {
    inclusion: {
      txHash,
      blockNumber: result.blockNumber,
      blockTimestamp: result.blockTimestamp,
    },
    finalization: {
      mode: 'published',
      txHash,
      ual: buildKnowledgeAssetUal(chainId, knowledgeAssetsContract, recoveredKaId),
      batchId: result.batchId.toString() as `${bigint}`,
      startKAId: asLiftJobBigInt(result.startKAId),
      endKAId: asLiftJobBigInt(result.endKAId),
      publisherAddress,
    },
  };
}
