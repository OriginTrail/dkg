// SPDX-License-Identifier: Apache-2.0
import { parsePreSignedAuthorAttestation } from '../../packages/cli/src/structured-input.js';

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

export class KaPublishCommandError extends Error implements CliResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;

  constructor(readonly step: 'create' | 'publish', kaName: string, result: CliResult) {
    const command = step === 'create' ? 'create --share' : 'publish';
    super(`ka ${command} ${kaName} failed (exit ${result.code})\nstdout: ${result.stdout}\nstderr: ${result.stderr}`);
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
  signal?.throwIfAborted();
  if ('extraArgs' in opts || 'createArgs' in opts || 'publishArgs' in opts) throw new Error('Use typed options for graph scope');
  if (opts.subGraphName !== undefined && !opts.subGraphName.trim()) throw new Error('Empty subgraph name');
  const kaName = opts.kaName ?? `harness-pub-${Date.now().toString(36)}-${++publishSeq}`;
  if (/[\r\n]/.test(kaName)) throw new Error('Asset name must be a single line');
  const scope = opts.subGraphName === undefined ? [] : ['--sub-graph-name', opts.subGraphName];
  const { preSignedAuthorAttestation, publisherNodeIdentityId, publishEpochs } = opts;
  const attestation = parsePreSignedAuthorAttestation(preSignedAuthorAttestation, cwd);
  const createArgs = attestation ? ['--json', '--pre-signed-author-attestation', JSON.stringify(attestation)] : [];
  const publishArgs = [
    ...(attestation ? ['--selected-author-agent-address', attestation.address] : []),
    ...(publishEpochs === undefined ? [] : ['--publish-epochs', String(publishEpochs)]),
    ...(publisherNodeIdentityId === undefined ? [] : ['--publisher-node-identity-id', String(publisherNodeIdentityId)]),
  ];
  const created = await runCli([
    'ka', 'create', kaName,
    '--context-graph-id', contextGraphId,
    '--input-file', inputFile,
    '--share',
    ...scope, ...createArgs,
  ]);
  if (created.code !== 0) throw new KaPublishCommandError('create', kaName, created);
  signal?.throwIfAborted();
  if (attestation) {
    const { authorDigest } = parseLastJsonBlock(created.stdout, 'ka create');
    if (typeof authorDigest !== 'string' || !/^0x[0-9a-f]{64}$/.test(authorDigest))
      throw new Error('Signed create did not return an author digest. Refusing to publish.');
    publishArgs.push('--expected-author-digest', authorDigest);
  }
  const published = await runCli([
    'ka', 'publish', kaName,
    '--context-graph-id', contextGraphId,
    ...scope, ...publishArgs, '--json',
  ]);
  if (published.code !== 0) throw new KaPublishCommandError('publish', kaName, published);
  const result = expectPublishSuccess(published.stdout);
  if (attestation && result.kaId !== BigInt(attestation.reservedKaId)) {
    throw new Error(`ka publish returned a different KA than the signed reservation\n${result.raw}`);
  }
  return result;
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
