import { assertPromoteAuthor } from './assertion-promote-seal.js';
import type { PromoteOwnershipReader } from './async-promote-ownership.js';
import type { PromoteRecoveryReason } from './promote-recovery-reason.js';
import { readAssertionPromoteEvidence } from './assertion-promote-evidence.js';
import {
  assertSafeIri, canonicalGraphScopedAuthorSealFromAssertionSealV1,
  computeCanonicalGraphScopedAuthorSealDigestV1, type AssertionSeal,
} from '@origintrail-official/dkg-core';
import { GraphManager, type TripleStore } from '@origintrail-official/dkg-storage';
import type { PublisherAssertionPromoteOptions, AssertionPromoteResult } from './assertion-promote-types.js';
import { createShareOperationId, createPromoteOperationIntent, normalizeNamedAccess, validatePromoteOperationIntent, assertPromoteOperationIntent,
  serializePromoteOperationIntent, type PromoteOperationIntent } from './promote-operation-intent.js';
import { decodeWorkspaceOperationTimestamp } from './workspace-operation-timestamp.js';

/** The last time that a date can state. */
const LAST_DATE_MS = 8.64e15;

/** Immutable replay authority. This is produced internally, never accepted from HTTP. */
export interface PromoteRecoveryBinding {
  readonly version: 1;
  readonly sealDigest: string;
  readonly intent: PromoteOperationIntent;
  readonly inventoryRequired: boolean;
  /** Whether the caller of the share named the intent's access policy. Missing where that is not known. */
  readonly accessPolicyNamed?: boolean;
  /**
   * What the caller of a repeated share names for the private part. The intent is that of the first share and stays:
   * it says how the operation was announced.
   */
  readonly namedAccess?: NamedShareAccess;
}

export type NamedShareAccess = Pick<PromoteOperationIntent, 'accessPolicy' | 'allowedPeers'>;

export function recoveryBindingConflict(message: string): Error {
  return Object.assign(new Error(message), { code: 'KA_PROMOTE_RECOVERY_BINDING_CONFLICT' });
}

/** A different valid operation won before this request acquired ownership. */
export class PromoteStaleAdmissionError extends Error {
  readonly code = 'KA_PROMOTE_RECOVERY_BINDING_CONFLICT';
  constructor(readonly existingOperationId: string) {
    super('Another share operation completed admission before this prepared request');
    this.name = 'PromoteStaleAdmissionError';
  }
}

/** Whether the caller of a share named its access policy, or left it to the context graph or the content. */
function namesAccessPolicy(opts?: PublisherAssertionPromoteOptions): opts is PublisherAssertionPromoteOptions & Pick<NamedShareAccess, 'accessPolicy'> {
  return opts?.accessPolicy !== undefined && opts.accessPolicyNamed !== false;
}

/**
 * Who may read the private part, as far as the caller of this share names it: null when it names nothing, undefined
 * when that is not known, as for a job of an earlier release.
 */
export function namedAccessOfShare(opts?: PublisherAssertionPromoteOptions): NamedShareAccess | null | undefined {
  const binding = opts?.recoveryBinding;
  if (!binding) return namesAccessPolicy(opts) ? normalizeNamedAccess(opts) : null;
  if (binding.namedAccess) return binding.namedAccess;
  return binding.accessPolicyNamed ? normalizeNamedAccess(binding.intent) : binding.accessPolicyNamed === false ? null : undefined;
}

function isNamedAccess(value: unknown): value is NamedShareAccess {
  const { accessPolicy, allowedPeers } = (value ?? {}) as Partial<NamedShareAccess>;
  return (accessPolicy === 'public' || accessPolicy === 'ownerOnly' || accessPolicy === 'allowList')
    && Array.isArray(allowedPeers) && allowedPeers.every((peer) => typeof peer === 'string' && peer.trim() !== '')
    && (accessPolicy === 'allowList') === (allowedPeers.length > 0);
}

function assertBindingHeader(value: unknown): asserts value is Omit<PromoteRecoveryBinding, 'intent'> & { intent: { operationId: string } } {
  const candidate = value as Partial<PromoteRecoveryBinding> | undefined;
  if (candidate?.version !== 1 || typeof candidate.sealDigest !== 'string'
    || !/^0x[0-9a-f]{64}$/.test(candidate.sealDigest)
    || typeof candidate.inventoryRequired !== 'boolean'
    || !['boolean', 'undefined'].includes(typeof candidate.accessPolicyNamed)
    || (candidate.namedAccess !== undefined && !isNamedAccess(candidate.namedAccess))
    || typeof candidate.intent?.operationId !== 'string'
    || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/.test(candidate.intent.operationId)) {
    throw recoveryBindingConflict('Missing or invalid immutable share recovery binding');
  }
}

/** Predicates validate without constructing and discarding frozen snapshots. */
export function isPromoteRecoveryBinding(value: unknown): value is PromoteRecoveryBinding {
  try {
    assertBindingHeader(value);
    assertPromoteOperationIntent(value.intent, value.intent.operationId);
    return true;
  } catch { return false; }
}

export function validatePromoteRecoveryBinding(value: unknown): PromoteRecoveryBinding {
  assertBindingHeader(value);
  const intent = validatePromoteOperationIntent(value.intent, value.intent.operationId);
  return Object.freeze({ version: 1, sealDigest: value.sealDigest, intent,
    inventoryRequired: value.inventoryRequired,
    ...(value.accessPolicyNamed === undefined ? {} : { accessPolicyNamed: value.accessPolicyNamed }),
    ...(value.namedAccess === undefined ? {} : { namedAccess: normalizeNamedAccess(value.namedAccess) }) });
}

export type PromoteRecoveryAdmission = PromoteRecoveryBinding | { completedResult: AssertionPromoteResult };
/** Read-only stored evidence; never constructs an admission or an operation ID. */
async function readPromoteRecoveryEvidence(
  store: TripleStore, contextGraphId: string, name: string, agentAddress: string,
  opts?: PublisherAssertionPromoteOptions,
) {
  const evidence = await readAssertionPromoteEvidence(store, contextGraphId, name, agentAddress, opts?.subGraphName);
  const seal = evidence.seal;
  if (!seal) throw recoveryBindingConflict('Durable sharing requires a complete finalized seal');
  assertPromoteAuthor(seal, opts?.authorAgentAddress);
  return { ...evidence, seal,
    sealDigest: computeCanonicalGraphScopedAuthorSealDigestV1(canonicalGraphScopedAuthorSealFromAssertionSealV1(seal)) };
}

/**
 * The time of a new share. Of two shares of one version every node keeps the later one, so it is never as old as the
 * one that this node holds, also when the clock was set back or the two are made in the same millisecond.
 */
export async function timeOfNextShare(
  store: TripleStore, { contextGraphId, subGraphName, ual }: { contextGraphId: string; subGraphName?: string; ual: string },
): Promise<number> {
  const metaGraph = new GraphManager(store).sharedMemoryMetaUri(contextGraphId, subGraphName);
  const held = await store.query(
    `SELECT ?at WHERE { GRAPH <${metaGraph}> { ?share <http://dkg.io/ontology/kaUal> <${assertSafeIri(ual)}> ; <http://dkg.io/ontology/publishedAt> ?at } }`,
    { source: 'publisher.promoteWmToSwm.heldShareTimes' },
  );
  const times = held.type === 'bindings' ? held.bindings.map((row) => decodeWorkspaceOperationTimestamp(row['at']!)) : [];
  return Math.max(Date.now(), ...times.flatMap((at) => at < LAST_DATE_MS ? [at + 1] : []));
}

/** Called under the lifecycle lock; only admission may create a new intent. */
export async function preparePromoteRecoveryBinding(
  store: TripleStore, contextGraphId: string, name: string, agentAddress: string,
  opts: PublisherAssertionPromoteOptions | undefined, inventoryRequired: boolean, readOwner: PromoteOwnershipReader,
  retireCompletion: () => Promise<void>,
  verifyCompleted?: (seal: AssertionSeal, operationId?: string) => Promise<AssertionPromoteResult | null>,
  beforeUncommittedAdmission?: () => Promise<void>,
  hasCommittedContent?: (seal: AssertionSeal) => Promise<boolean>,
): Promise<PromoteRecoveryAdmission> {
  const evidence = await readPromoteRecoveryEvidence(store, contextGraphId, name, agentAddress, opts);
  const { seal, sealDigest } = evidence;
  const layer = evidence.readLayer();
  let operation: ReturnType<typeof evidence.readOperation>;
  try { operation = evidence.readOperation(); }
  catch (error) {
    // Refusing corrupt persisted authority must also revoke its publish certificate.
    await retireCompletion();
    throw error;
  }
  if ((operation.kind === 'legacy' || (operation.kind === 'absent' && layer === 'VM')) && verifyCompleted) {
    const owner = await readOwner({ contextGraphId, assertionName: name, agentAddress, subGraphName: opts?.subGraphName });
    if (owner) {
      await retireCompletion();
      throw Object.assign(new Error('The admitted share lost its immutable intent; its original recovery owner requires inspection'),
        { code: 'KA_PROMOTE_RECOVERY_REQUIRED', recoveryReason: 'share-intent-missing' satisfies PromoteRecoveryReason,
          recoveryJobId: owner.jobId });
    }
    const completedResult = await verifyCompleted(seal, operation.kind === 'legacy' ? operation.operationId : undefined);
    if (completedResult) return { completedResult };
  }
  if (operation.kind === 'legacy') {
    await retireCompletion();
    throw recoveryBindingConflict('The existing share operation lacks a complete immutable intent');
  }
  if (beforeUncommittedAdmission) {
    // A failed pre-commit attempt can persist its intent without owning recovery.
    // Content presence only exempts admission preflight; replay still validates the seal/payload.
    const owner = operation.kind === 'complete'
      ? await readOwner({ contextGraphId, assertionName: name, agentAddress, subGraphName: opts?.subGraphName }) : undefined;
    const committed = operation.kind === 'complete' && (layer === 'SWM' || layer === 'VM'
      || (!owner && await hasCommittedContent?.(seal)));
    if (!owner && !committed) await beforeUncommittedAdmission();
  }
  const intent = operation.kind === 'complete' ? operation.intent
    : createPromoteOperationIntent({ operationId: createShareOperationId(),
      timestampMs: await timeOfNextShare(store, { contextGraphId, subGraphName: opts?.subGraphName, ual: seal.kaUal! }),
      publisherPeerId: opts?.publisherPeerId, confirmationRequired: opts?.confirmBeforeCommit !== undefined,
      accessPolicy: opts?.accessPolicy ?? (seal.privateTripleCount ? 'ownerOnly' : 'public'), allowedPeers: opts?.allowedPeers });
  return validatePromoteRecoveryBinding({ version: 1, intent, inventoryRequired, sealDigest,
    ...(operation.kind !== 'complete' ? { accessPolicyNamed: namesAccessPolicy(opts) }
      : namesAccessPolicy(opts) ? { namedAccess: normalizeNamedAccess(opts) } : {}) });
}

/** Recheck immutable stored evidence before entering any replay mutation. */
export async function assertPromoteRecoveryBinding(
  store: TripleStore, contextGraphId: string, name: string, agentAddress: string,
  opts: PublisherAssertionPromoteOptions, retireCompletion: () => Promise<void>, phase: 'admission' | 'replay',
) {
  const binding = validatePromoteRecoveryBinding(opts.recoveryBinding);
  const current = await readPromoteRecoveryEvidence(store, contextGraphId, name, agentAddress, opts);
  if (current.sealDigest !== binding.sealDigest) throw recoveryBindingConflict('The sealed asset changed after durable share admission');
  let operation: ReturnType<typeof current.readOperation>;
  try {
    operation = current.readOperation();
    if (operation.kind === 'legacy') throw recoveryBindingConflict('The original share operation lost its immutable intent');
  } catch (error) {
    // Only deterministic persisted-operation validation is inside this catch.
    // Reads and caller/seal validation above must not revoke a valid certificate.
    await retireCompletion();
    throw error;
  }
  if (operation.kind === 'complete'
    && serializePromoteOperationIntent(operation.intent) !== serializePromoteOperationIntent(binding.intent)) {
    // Another request can win between preparation and admission. Its valid
    // operation is not corrupt merely because this unadmitted binding is stale.
    if (phase === 'admission') throw new PromoteStaleAdmissionError(operation.intent.operationId);
    await retireCompletion();
    throw recoveryBindingConflict('The immutable share operation changed after durable admission');
  }
  return current;
}
