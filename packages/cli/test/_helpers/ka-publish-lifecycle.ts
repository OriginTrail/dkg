// SPDX-License-Identifier: Apache-2.0
import { ethers } from 'ethers';
import { buildAuthorAttestationTypedData } from '../../../core/src/crypto/ack.js';
import { assertCanonicalGraphScopedAuthorSealV1 } from '../../../core/src/canonical-author-seal-payload.js';
import type { ConfirmedCatalogObligationPendingResponseV1 } from '../../src/knowledge-asset-publish-response.js';
import { decodePublishPin } from '../../../core/src/finalized-publish-pin.js';
import { parsePreSignedAuthorAttestation } from '../../src/structured-input.js';

export interface CliResult {
  code: number;
  stdout: string;
  stderr: string;
}

/**
 * Extract the final JSON object a CLI command prints after human/log lines.
 * Many devnet suites use JSON mode on commands that still emit progress text;
 * scanning from the last object start keeps those assertions consistent.
 */
export function parseLastJsonBlock<T extends Record<string, unknown> = Record<string, unknown>>(
  stdout: string,
  label = 'CLI stdout',
): T {
  for (let i = stdout.lastIndexOf('\n{'); i >= 0; i = i === 0 ? -1 : stdout.lastIndexOf('\n{', i - 1)) {
    const candidate = stdout.slice(i).trim();
    try {
      return JSON.parse(candidate) as T;
    } catch {
      // keep scanning earlier object starts
    }
  }

  try {
    return JSON.parse(stdout.trim()) as T;
  } catch {
    throw new Error(`no JSON object in ${label}:\n${stdout.slice(0, 2000)}`);
  }
}

export interface PublishResult {
  status: typeof PUBLISH_OK[number];
  kaId: bigint;
  txHash?: string;
  raw: string;
}

export interface KaPublishOptions {
  kaName?: string;
  timeoutMs?: number;
  /** Single scope shared by creation and publication. */
  subGraphName?: string;
  preSignedAuthorAttestation?: string;
  publishEpochs?: number;
  publisherNodeIdentityId?: bigint;
}

interface PublishScope {
  readonly contextGraphId: string;
  readonly kaName: string;
  readonly subGraphName?: string;
  readonly publishEpochs?: number;
  readonly publisherNodeIdentityId?: bigint;
}

/** Only a pinned reservation can be resumed after interruption. */
export interface KaPublishIntent extends PublishScope {
  readonly kind: 'signed';
  readonly author: string;
  readonly digest: string;
  readonly shareOperationId: string;
  readonly reservedKaId: bigint;
}
type Created = (PublishScope & { kind: 'unsigned' }) | KaPublishIntent;

// Only promise the fields validated at the subprocess boundary. Keep the
// full recovery object, including any additional daemon fields, on the error.
type PendingCatalogReceipt = Record<string, unknown> & Pick<ConfirmedCatalogObligationPendingResponseV1,
  'status' | 'code' | 'catalogObligationPending' | 'txHash' | 'blockNumber'>;

function isReceiptObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function pendingReceipt(stdout: string, intent?: KaPublishIntent): PendingCatalogReceipt | undefined {
  let response: unknown;
  try { response = parseLastJsonBlock(stdout); }
  catch { return undefined; }
  if (!isReceiptObject(response) || response.status !== 'confirmed' || response.code !== 'CONFIRMED_CATALOG_OBLIGATION_PENDING'
    || response.catalogObligationPending !== true || typeof response.txHash !== 'string'
    || !/^0x[0-9a-f]{64}$/i.test(response.txHash) || typeof response.blockNumber !== 'number'
    || !Number.isSafeInteger(response.blockNumber) || response.blockNumber < 0) return undefined;
  if (intent) {
    // Transaction evidence alone cannot identify the signed version.
    // Preserve a repair receipt without claiming that this intent landed.
    if (response.retryAction === 'repair_confirmed_catalog_evidence' && response.recovery === undefined) {
      const tx = response.confirmedTransaction;
      if (isReceiptObject(tx) && tx.txHash === response.txHash && tx.blockNumber === response.blockNumber)
        return response as PendingCatalogReceipt;
      return undefined;
    }
    const recovery = response.recovery;
    if (!isReceiptObject(recovery) || !isReceiptObject(recovery.seal)) return undefined;
    const seal = recovery.seal;
    if (intent.subGraphName !== undefined || recovery.subGraphName !== null
      || recovery.contextGraphId !== intent.contextGraphId || recovery.assertionCoordinate !== intent.kaName
      || recovery.transactionHash !== response.txHash || recovery.blockNumber !== response.blockNumber
      || seal.reservedKaId !== String(intent.reservedKaId) || typeof seal.authorAddress !== 'string'
      || seal.authorAddress.toLowerCase() !== intent.author.toLowerCase()) return undefined;
    try {
      assertCanonicalGraphScopedAuthorSealV1(seal);
      const typed = buildAuthorAttestationTypedData({
        chainId: BigInt(seal.assertedAtChainId), kav10Address: seal.assertedAtKav10Address,
        authorAddress: seal.authorAddress, reservedKaId: intent.reservedKaId,
        merkleRoot: ethers.getBytes(seal.assertionMerkleRoot), schemeVersion: Number(seal.authorSchemeVersion),
      });
      if (ethers.TypedDataEncoder.hash(typed.domain, typed.types, typed.message) !== intent.digest.toLowerCase())
        return undefined;
    } catch { return undefined; }
  }
  return response as PendingCatalogReceipt;
}

export class KaPublishCommandError extends Error implements CliResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;

  constructor(
    readonly step: 'create' | 'publish', kaName: string, result: CliResult,
    readonly intent?: KaPublishIntent,
    readonly outcome: 'not-submitted' | 'unknown' | 'confirmed' = 'unknown',
    cause?: unknown,
    readonly receipt?: PendingCatalogReceipt,
  ) {
    const command = step === 'create' ? 'create --share' : 'publish';
    const detail = cause instanceof Error ? `: ${cause.message}` : '';
    super(`ka ${command} ${kaName} failed (exit ${result.code})${detail}\nstdout: ${result.stdout}\nstderr: ${result.stderr}`, { cause });
    this.name = 'KaPublishCommandError';
    this.code = result.code;
    this.stdout = result.stdout;
    this.stderr = result.stderr;
  }
}

const PUBLISH_OK = ['confirmed', 'finalized', 'tentative'] as const;

let publishSeq = 0;

export async function runKaPublishLifecycle(
  runCli: (args: string[]) => Promise<CliResult>,
  cwd: string, contextGraphId: string, inputFile: string, opts: KaPublishOptions = {},
  signal?: AbortSignal,
): Promise<PublishResult> {
  const prepared = await stage(runCli, cwd, contextGraphId, inputFile, opts, signal);
  if (signal?.aborted) {
    throw new KaPublishCommandError('publish', prepared.kaName, { code: -1, stdout: '', stderr: '' },
      prepared.kind === 'signed' ? prepared : undefined, 'not-submitted', signal.reason);
  }
  return submit(runCli, prepared);
}

/** Explicit preparation is available only for resumable signed publications. */
export async function prepareKaPublish(
  runCli: (args: string[]) => Promise<CliResult>,
  cwd: string, contextGraphId: string, inputFile: string, opts: KaPublishOptions & { preSignedAuthorAttestation: string },
  signal?: AbortSignal,
): Promise<KaPublishIntent> {
  if (!opts?.preSignedAuthorAttestation) throw new Error('Preparing a resumable publish requires a signed author attestation');
  const intent = await stage(runCli, cwd, contextGraphId, inputFile, opts, signal);
  if (intent.kind !== 'signed') throw new Error('Missing signed reservation');
  return intent;
}

async function stage(
  runCli: (args: string[]) => Promise<CliResult>,
  cwd: string, contextGraphId: string, inputFile: string, opts: KaPublishOptions, signal?: AbortSignal,
): Promise<Created> {
  signal?.throwIfAborted();
  if ('extraArgs' in opts || 'createArgs' in opts || 'publishArgs' in opts) throw new Error('Use typed options for graph scope');
  if (opts.subGraphName !== undefined && !opts.subGraphName.trim()) throw new Error('Empty subgraph name');
  const kaName = opts.kaName ?? `harness-pub-${Date.now().toString(36)}-${++publishSeq}`;
  if (/[\r\n]/.test(kaName)) throw new Error('Asset name must be a single line');
  const scope = opts.subGraphName === undefined ? [] : ['--sub-graph-name', opts.subGraphName];
  const { preSignedAuthorAttestation, publisherNodeIdentityId, publishEpochs } = opts;
  const attestation = parsePreSignedAuthorAttestation(preSignedAuthorAttestation, cwd);
  const createArgs = attestation ? ['--json', '--pre-signed-author-attestation', JSON.stringify(attestation)] : [];
  const target = { contextGraphId, kaName, subGraphName: opts.subGraphName, publishEpochs, publisherNodeIdentityId };
  const created = await runCli([
    'ka', 'create', kaName,
    '--context-graph-id', contextGraphId,
    '--input-file', inputFile,
    '--share',
    ...scope, ...createArgs,
  ]);
  if (created.code !== 0) throw new KaPublishCommandError('create', kaName, created, undefined, 'not-submitted');
  if (attestation) {
    let response: Record<string, unknown>;
    try {
      response = parseLastJsonBlock(created.stdout, 'ka create');
      if (!response || typeof response !== 'object' || Array.isArray(response)) throw new Error('Invalid signed create result');
    } catch (error) {
      throw new KaPublishCommandError('create', kaName, created, undefined, 'not-submitted', error);
    }
    const { authorDigest, shareOperationId } = response;
    const pin = decodePublishPin({ expectedAuthorDigest: authorDigest, expectedShareOperationId: shareOperationId });
    if (!pin && typeof shareOperationId === 'string' && shareOperationId.trim())
      throw new KaPublishCommandError('create', kaName, created, undefined, 'not-submitted',
        new Error('Signed create did not return an author digest. Refusing to publish.'));
    if (!pin)
      throw new KaPublishCommandError('create', kaName, created, undefined, 'not-submitted', new Error('Missing share operation ID'));
    return Object.freeze({
      ...target,
      contextGraphId: typeof response.contextGraphId === 'string' && response.contextGraphId.length > 0
        ? response.contextGraphId : contextGraphId,
      kind: 'signed', shareOperationId: pin.expectedShareOperationId, author: attestation.address, digest: pin.expectedAuthorDigest,
      reservedKaId: BigInt(attestation.reservedKaId),
    });
  }
  return { ...target, kind: 'unsigned' };
}

/** After an unknown outcome, inspect the reservation before explicitly retrying. */
export async function resumeKaPublish(
  runCli: (args: string[]) => Promise<CliResult>, intent: KaPublishIntent,
): Promise<PublishResult> {
  if (intent?.kind !== 'signed' || !intent.author || typeof intent.reservedKaId !== 'bigint'
    || !decodePublishPin({ expectedAuthorDigest: intent.digest, expectedShareOperationId: intent.shareOperationId })) throw new Error('A signed reservation is required to resume publication');
  return submit(runCli, intent);
}

async function submit(runCli: (args: string[]) => Promise<CliResult>, scope: Created): Promise<PublishResult> {
  const intent = scope.kind === 'signed' ? scope : undefined;
  const { kaName, contextGraphId, subGraphName, publishEpochs, publisherNodeIdentityId } = scope;
  let published: CliResult = { code: -1, stdout: '', stderr: '' };
  try {
    published = await runCli([
      'ka', 'publish', kaName, '--context-graph-id', contextGraphId,
      ...(subGraphName === undefined ? [] : ['--sub-graph-name', subGraphName]),
      ...(intent ? ['--selected-author-agent-address', intent.author] : []),
      ...(publishEpochs === undefined ? [] : ['--publish-epochs', String(publishEpochs)]),
      ...(publisherNodeIdentityId === undefined ? [] : ['--publisher-node-identity-id', String(publisherNodeIdentityId)]),
      ...(intent ? ['--expected-author-digest', intent.digest, '--expected-share-operation-id', intent.shareOperationId] : []),
      '--json',
    ]);
    if (published.code === 0) {
      const result = expectPublishSuccess(published.stdout);
      if (intent && result.kaId !== intent.reservedKaId)
        throw new Error('ka publish returned a different KA than the signed reservation');
      return result;
    }
  } catch (cause) {
    throw new KaPublishCommandError('publish', kaName, published, intent, 'unknown', cause);
  }
  // The transaction is final even though recording the catalog obligation failed.
  // Keep the complete observation payload so callers can recover without republishing.
  const receipt = pendingReceipt(published.stdout, intent);
  const verified = receipt && (!intent || receipt.recovery !== undefined);
  throw new KaPublishCommandError('publish', kaName, published, intent, verified ? 'confirmed' : 'unknown', undefined, receipt);
}

function expectPublishSuccess(raw: string): PublishResult {
  const response = parseLastJsonBlock(raw, 'ka publish');
  const id = response?.kaId;
  const result = {
    status: typeof response?.status === 'string' ? response.status.toLowerCase() : 'unknown',
    kaId: typeof id === 'string' && /^\d+$/.test(id) ? BigInt(id)
      : typeof id === 'number' && Number.isSafeInteger(id) ? BigInt(id) : undefined,
    txHash: typeof response?.txHash === 'string' && /^0x[0-9a-f]+$/i.test(response.txHash) ? response.txHash : undefined,
    raw,
  };
  const status = PUBLISH_OK.find(value => value === result.status);
  if (!status) throw new Error(`ka publish status="${result.status}", expected one of ${PUBLISH_OK.join('/')}\n${result.raw}`);
  if (result.kaId === undefined || result.kaId <= 0n) {
    throw new Error(`ka publish surfaced no positive "KA ID:" (kaId=${result.kaId})\n${result.raw}`);
  }
  return { ...result, status, kaId: result.kaId };
}
