/**
 * Shared stub daemon, fixtures and CLI runner for the knowledge-asset CLI
 * smoke suites (knowledge-asset-cli-smoke-*.test.ts). The packaged smoke
 * invokes the built CLI, and the focused suites parse the same commands in
 * process for coverage of their full HTTP and output paths. Each suite owns
 * its DKG_HOME, stub daemon and request log.
 */
import { missingRecipient } from './_helpers/missing-share-recipient.js';
import { onTestFinished, vi } from 'vitest';
import { Command, CommanderError } from 'commander';
import { createServer } from 'node:http';
import { execFile } from 'node:child_process';
import { format, promisify } from 'node:util';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { ethers } from 'ethers';
import { ConfirmedCatalogObligationErrorV1, parseConfirmedCatalogObligationRecoveryV1 } from '@origintrail-official/dkg-agent';
import { buildAuthorAttestationTypedData, contextGraphAssertionUri, createOperationContext } from '@origintrail-official/dkg-core';
import { confirmedCatalogObligationResponse } from '../src/daemon/routes/confirmed-catalog-obligation.js';
import { registerKnowledgeAssetCommand } from '../src/commands/knowledge-asset.js';

const execFileAsync = promisify(execFile);
export interface CliInvocation { readonly env: NodeJS.ProcessEnv; readonly signal: AbortSignal; }
export interface SmokeCall { method: string; url: string; body?: any; contentType?: string }
export interface SmokeEnvironment {
  readonly dkgHome: string;
  readonly port: string;
  close(): Promise<void>;
}
const CLI_ENTRY = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
export const AUTHOR_AGENT_ADDRESS = `0x${'11'.repeat(20)}`;
export const PENDING_OBLIGATION = {
  status: 'confirmed', code: 'CONFIRMED_CATALOG_OBLIGATION_PENDING', catalogObligationPending: true,
  error: 'Confirmed publication catalog obligation was not durably recorded; recovery is required',
  txHash: `0x${'ab'.repeat(32)}`, blockNumber: 100,
  recovery: { version: 1, contextGraphId: 'pending-obligation', assertionCoordinate: 'paper', subGraphName: null,
    transactionHash: `0x${'ab'.repeat(32)}`, blockNumber: 100,
    seal: { authorAddress: AUTHOR_AGENT_ADDRESS, assertionMerkleRoot: `0x${'11'.repeat(32)}`,
      authorAttestationR: `0x${'22'.repeat(32)}`, authorAttestationVS: `0x${'33'.repeat(32)}`,
      authorSchemeVersion: '1', assertedAtChainId: '31337', assertedAtKav10Address: AUTHOR_AGENT_ADDRESS,
      reservedKaId: ((BigInt(AUTHOR_AGENT_ADDRESS) << 96n) | 7n).toString(),
      assertionFinalizedAt: '2026-10-11T12:00:00.000Z', contentScopeVersion: '2',
      kaUal: `did:dkg:evm:31337/${AUTHOR_AGENT_ADDRESS}/7`, assertionVersion: '2',
      publicTripleCount: '1', privateTripleCount: '0', privateMerkleRoot: null } },
  retryAction: 'observe_confirmed_catalog_obligation', retryUrl: '/api/knowledge-assets/paper/vm/observe-confirmed',
};
export const PRE_SIGNED_AUTHOR_ATTESTATION = {
  address: `0x${'22'.repeat(20)}`,
  reservedKaId: ((BigInt('0x' + '22'.repeat(20)) << 96n) | 7n).toString(),
  signature: { r: `0x${'33'.repeat(32)}`, vs: `0x${'44'.repeat(32)}` },
};

/** Write the input fixtures, then serve the stub daemon on an ephemeral loopback port. */
export async function openSmokeEnvironment(record: (call: SmokeCall) => void): Promise<SmokeEnvironment> {
  const dkgHome = await mkdtemp(join(tmpdir(), 'dkg-ka-cli-'));
  let server: ReturnType<typeof createServer> | undefined;
  const close = async () => {
    if (server) await new Promise<void>((resolve) => server?.close(() => resolve()));
    await rm(dkgHome, { recursive: true, force: true });
  };
  try {
    await writeSmokeFixtures(dkgHome);
    server = createSmokeDaemon(record);
    const smokeServer = server;
    const port = await new Promise<string>((resolve, reject) => {
      smokeServer.once('error', reject);
      smokeServer.listen(0, '127.0.0.1', () => {
        const addr = smokeServer.address();
        resolve(typeof addr === 'object' && addr ? String(addr.port) : '0');
      });
    });
    return { dkgHome, port, close };
  } catch (error) {
    await close();
    throw error;
  }
}

async function writeSmokeFixtures(dkgHome: string): Promise<void> {
  await writeFile(join(dkgHome, 'paper.md'), '# Paper\n\nAcme logistics note.\n');
  await writeFile(
    join(dkgHome, 'paper.nt'),
    '<urn:company:acme> <http://schema.org/name> "Acme" .\n',
  );
  await writeFile(
    join(dkgHome, 'mixed-graphs.nq'),
    [
      '<urn:company:default> <http://schema.org/name> "Default" .',
      '<urn:company:named> <http://schema.org/name> "Named" <urn:graph:named> .',
      '',
    ].join('\n'),
  );
  await writeFile(join(dkgHome, 'named.jsonld'), JSON.stringify({
    '@context': { name: 'http://schema.org/name' },
    '@id': 'urn:graph:named',
    '@graph': [{ '@id': 'urn:company:named', name: 'Named' }],
  }));
  await writeFile(join(dkgHome, 'mixed.jsonld'), JSON.stringify([
    { '@id': 'urn:company:default', 'http://schema.org/name': 'Default' },
    { '@id': 'urn:graph:named', '@graph': [{ '@id': 'urn:company:named', 'http://schema.org/name': 'Named' }] },
  ]));
  await writeFile(join(dkgHome, 'legacy.jsonld'), JSON.stringify([{
    subject: 'urn:company:legacy', predicate: 'http://schema.org/name',
    object: '"Legacy"', graph: 'urn:graph:legacy',
  }]));
  await writeFile(
    join(dkgHome, 'attestation.json'),
    JSON.stringify(PRE_SIGNED_AUTHOR_ATTESTATION),
  );
}

function createSmokeDaemon(record: (call: SmokeCall) => void): ReturnType<typeof createServer> {
  return createServer(async (req, res) => {
    const method = req.method ?? '';
    const url = req.url ?? '';

    if (method === 'POST' && url === PENDING_OBLIGATION.retryUrl) {
      const body = await readJsonBody(req); record({ method, url, body });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'confirmed', catalogObligationPending: false }));
      return;
    }

    if (method === 'POST' && url === '/api/knowledge-assets') {
      const body = await readJsonBody(req);
      record({ method, url, body });
      if (body.name === 'partial-create' || body.name === 'failed-share') {
        res.writeHead(body.name === 'partial-create' ? 207 : 503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          name: body.name,
          assertionUri: `did:dkg:context-graph:${body.contextGraphId}/assertion/0xAgent/${body.name}`,
          status: 'wm-sealed',
          ...(body.preSignedAuthorAttestation && { authorDigest: body.contextGraphId === 'pending-obligation' ? SIGNED_DIGEST : '0x' + '77'.repeat(32) }),
          ...(body.preSignedAuthorAttestation && { receipt: 'x'.repeat(384 * 1024) }),
          created: true,
          swmShared: false,
          publishReady: false,
          errors: [{ phase: 'swm-share', error: 'curator acknowledgement timed out' }],
        }));
        return;
      }
      res.writeHead(201, { 'Content-Type': 'application/json' });
      const promotedCount = body.name === 'already-shared-create' ? 0 : 1;
      res.end(JSON.stringify({
        name: body.name,
        assertionUri: `did:dkg:context-graph:${body.contextGraphId}/assertion/0xAgent/${body.name}`,
        ...(body.preSignedAuthorAttestation && { authorDigest: body.contextGraphId === 'pending-obligation' ? SIGNED_DIGEST : '0x' + '77'.repeat(32) }),
        status: body.alsoShareSwm ? 'swm-shared' : 'wm-sealed',
        written: Array.isArray(body.quads) ? body.quads.length : undefined,
        merkleRoot: `0x${'11'.repeat(32)}`,
        shareOperationId: body.alsoShareSwm ? 'share-op-create' : undefined,
        swmShared: body.alsoShareSwm ? true : undefined,
        promotedCount: body.alsoShareSwm ? promotedCount : undefined,
        publishReady: body.alsoShareSwm ? true : undefined,
      }));
      return;
    }

    const lifecycle = url.match(/^\/api\/knowledge-assets\/paper\/(wm\/write|wm\/finalize|swm\/share|swm\/share-async|vm\/publish|vm\/publish-pinned|vm\/publish-async|wm\/pull-from|wm\/discard)$/);
    if (method === 'POST' && lifecycle) {
      const body = await readJsonBody(req);
      record({ method, url, body });
      if (lifecycle[1] === 'swm/share' && body.contextGraphId === 'missing-recipient') {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          error: missingRecipient,
        }));
        return;
      }
      const isSharePartial = lifecycle[1] === 'swm/share' && body.contextGraphId === 'partial-share';
      const isPublishPartial = lifecycle[1] === 'vm/publish' && body.contextGraphId === 'partial-binding';
      if (lifecycle[1] === 'vm/publish-pinned' && body.contextGraphId === 'pending-obligation'
        && body.selectedAuthorAgentAddress === PRE_SIGNED_AUTHOR_ATTESTATION.address
        && body.expectedShareOperationId === 'share-op-create' && body.expectedAuthorDigest === SIGNED_DIGEST) {
        res.writeHead(207, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(SIGNED_PENDING_OBLIGATION)); return;
      }
      if (lifecycle[1] === 'vm/publish' && body.contextGraphId === 'pending-obligation') {
        res.writeHead(207, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(PENDING_OBLIGATION)); return;
      }
      res.writeHead(
        lifecycle[1] === 'vm/publish-async'
          ? 202
          : isSharePartial || isPublishPartial
            ? 207
            : 200,
        { 'Content-Type': 'application/json' },
      );
      if (lifecycle[1] === 'wm/write') {
        res.end(JSON.stringify({ written: Array.isArray(body.quads) ? body.quads.length : 0 }));
      } else if (lifecycle[1] === 'wm/finalize') {
        res.end(JSON.stringify({ merkleRoot: `0x${'22'.repeat(32)}`, eip712Digest: `0x${'33'.repeat(32)}` }));
      } else if (lifecycle[1] === 'swm/share') {
        if (isSharePartial) {
          res.end(JSON.stringify({
            swmShared: false,
            promotedCount: 0,
            publishReady: false,
            errors: [{ phase: 'swm-share', error: 'curator acknowledgement timed out' }],
          }));
          return;
        }
        const promotedCount = body.contextGraphId === 'already-shared' ? 0 : 2;
        res.end(JSON.stringify({
          swmShared: true,
          promotedCount,
          sealed: !body.skipSeal,
          publishReady: !body.skipSeal,
          shareOperationId: 'share-op-1',
        }));
      } else if (lifecycle[1] === 'swm/share-async') {
        res.end(JSON.stringify({ jobId: 'share-job-1', state: 'queued' }));
      } else if (lifecycle[1] === 'vm/publish' || lifecycle[1] === 'vm/publish-pinned') {
        if (body.contextGraphId === 'attested') {
          // Both the default author and the signed author have a ready seal named paper.
          const kaId = body.selectedAuthorAgentAddress === PRE_SIGNED_AUTHOR_ATTESTATION.address
            ? PRE_SIGNED_AUTHOR_ATTESTATION.reservedKaId : '42';
          res.end(JSON.stringify({ kaId, ual: 'did:dkg:ka:' + kaId, txHash: '0x' + 'ab'.repeat(32), status: 'confirmed' }));
          return;
        }
        if (isPublishPartial) {
          res.end(JSON.stringify({
            kaId: '42',
            ual: 'did:dkg:ka:42',
            txHash: '0xpublish',
            status: 'confirmed',
            contextGraphError: 'binding quorum was not reached',
          }));
          return;
        }
        res.end(JSON.stringify({ kaId: '42', ual: 'did:dkg:ka:42', txHash: '0xpublish', status: 'confirmed' }));
      } else if (lifecycle[1] === 'vm/publish-async') {
        res.end(JSON.stringify({
          jobId: 'vm-job-1',
          status: 'accepted',
          contextGraphId: body.contextGraphId,
          name: 'paper',
          shareOperationId: 'share-op-1',
          contentScopeVersion: 2,
          kaUal: 'did:dkg:31337/0x1111111111111111111111111111111111111111/7',
          assertionVersion: '1',
          publicTripleCount: 1,
          privateTripleCount: 0,
          sealMerkleRoot: `0x${'44'.repeat(32)}`,
          intentKey: `sha256:${'55'.repeat(32)}`,
        }));
      } else if (lifecycle[1] === 'wm/pull-from') {
        res.end(JSON.stringify({ wmDraft: 'open', seededFrom: { layer: body.layer }, replaced: body.onConflict === 'replace' }));
      } else {
        res.end(JSON.stringify({ discarded: true }));
      }
      return;
    }

    if (method === 'POST' && url === '/api/knowledge-assets/paper-doc/wm/import-file') {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      record({
        method,
        url,
        body: Buffer.concat(chunks).toString('latin1'),
        contentType: String(req.headers['content-type'] ?? ''),
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        assertionUri: 'did:dkg:context-graph:research/assertion/0xAgent/paper-doc',
        fileHash: 'keccak256:filehash',
        detectedContentType: 'text/markdown',
        extraction: { status: 'completed', tripleCount: 3 },
      }));
      return;
    }

    if (method === 'GET' && url === '/api/knowledge-assets/paper-doc/wm/extraction-status?contextGraphId=research') {
      record({ method, url });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'completed', tripleCount: 3, fileHash: 'keccak256:filehash' }));
      return;
    }

    if (method === 'GET' && url === '/api/knowledge-assets/paper/wm/quads?contextGraphId=research') {
      record({ method, url });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        count: 1,
        quads: [{
          subject: 'urn:company:acme',
          predicate: 'http://schema.org/name',
          object: '"Acme"',
          graph: 'did:dkg:context-graph:research/assertion/paper',
        }],
      }));
      return;
    }

    if (method === 'GET' && url === '/api/knowledge-assets/paper?contextGraphId=research') {
      record({ method, url });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ name: 'paper', state: 'swm-shared', wmCurrentAssertion: 'wm-1', swmCurrentAssertion: 'swm-1' }));
      return;
    }

    if (method === 'GET' && url === '/api/knowledge-assets/swm/share-jobs?contextGraphId=research&state=queued&limit=5') {
      record({ method, url });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        jobs: [{
          jobId: 'share-job-1',
          state: 'queued',
          contextGraphId: 'research',
          assertionName: 'paper',
          entities: 'all',
          enqueuedAt: '2026-07-02T00:00:00.000Z',
          updatedAt: '2026-07-02T00:00:00.000Z',
          attempts: 0,
          maxAttempts: 3,
        }],
      }));
      return;
    }

    if (method === 'GET' && url === '/api/knowledge-assets/swm/share-jobs/share-job-1') {
      record({ method, url });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        jobId: 'share-job-1',
        state: 'queued',
        contextGraphId: 'research',
        assertionName: 'paper',
        entities: 'all',
        enqueuedAt: '2026-07-02T00:00:00.000Z',
        updatedAt: '2026-07-02T00:00:00.000Z',
        attempts: 0,
        maxAttempts: 3,
      }));
      return;
    }

    if (method === 'DELETE' && url === '/api/knowledge-assets/swm/share-jobs/share-job-1') {
      record({ method, url });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jobId: 'share-job-1', state: 'failed' }));
      return;
    }

    if (method === 'POST' && url === '/api/knowledge-assets/swm/share-jobs/share-job-1/recover') {
      record({ method, url, body: await readJsonBody(req) });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jobId: 'share-job-1', state: 'queued' }));
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Not found' }));
  });
}

export function testInvocation(dkgHome: string, apiPort: string, onFinished: (cleanup: () => void) => void = onTestFinished): CliInvocation {
  const env = { ...process.env, DKG_HOME: dkgHome, DKG_API_PORT: apiPort };
  const lifetime = new AbortController();
  // A timed-out sequence must neither keep its child alive nor issue the
  // remaining commands against the following test's HTTP request collector.
  onFinished(() => lifetime.abort());
  return { env, signal: lifetime.signal };
}

export async function runCli(args: string[], { env, signal }: CliInvocation): Promise<{ stdout: string; stderr: string }> {
  signal.throwIfAborted();
  return execFileAsync(process.execPath, [CLI_ENTRY, ...args], { env, signal });
}

// A numeric child exit is a command result. Aborts, signals and launch
// errors have no such result and must keep their original cause.
export async function runPackagedStep(args: string[], invocation: CliInvocation) {
  try {
    return { ...await runCli(args, invocation), code: 0 };
  } catch (cause) {
    if (cause instanceof Error && 'code' in cause && typeof cause.code === 'number'
      && 'stdout' in cause && typeof cause.stdout === 'string'
      && 'stderr' in cause && typeof cause.stderr === 'string') {
      return { code: cause.code, stdout: cause.stdout, stderr: cause.stderr };
    }
    throw cause;
  }
}

export async function runCliInProcess(args: string[], { env, signal }: CliInvocation): Promise<{ stdout: string; stderr: string }> {
  signal.throwIfAborted();
  let stdout = '';
  let stderr = '';
  const program = new Command('dkg').exitOverride().configureOutput({
    writeOut: text => { stdout += text; },
    writeErr: text => { stderr += text; },
  });
  registerKnowledgeAssetCommand(program);
  vi.stubEnv('DKG_HOME', env.DKG_HOME);
  vi.stubEnv('DKG_API_PORT', env.DKG_API_PORT);
  const log = vi.spyOn(console, 'log').mockImplementation((...values) => { stdout += `${format(...values)}\n`; });
  const error = vi.spyOn(console, 'error').mockImplementation((...values) => { stderr += `${format(...values)}\n`; });
  const exit = vi.spyOn(process, 'exit').mockImplementation(code => {
    throw new CommanderError(Number(code ?? 0), 'process.exit', stderr.trim());
  });
  try {
    await program.parseAsync(args, { from: 'user' });
    return { stdout, stderr };
  } catch (failure) {
    if (!(failure instanceof CommanderError)) throw failure;
    throw Object.assign(failure, { code: failure.exitCode, stdout, stderr });
  } finally {
    exit.mockRestore();
    error.mockRestore();
    log.mockRestore();
    vi.unstubAllEnvs();
  }
}

async function readJsonBody(req: Parameters<Parameters<typeof createServer>[0]>[0]): Promise<any> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  const raw = Buffer.concat(chunks).toString('utf-8');
  return raw ? JSON.parse(raw) : {};
}


const signer = PRE_SIGNED_AUTHOR_ATTESTATION;
const reservedKaId = BigInt(signer.reservedKaId);
const commitment = { chainId: 31337n, kav10Address: AUTHOR_AGENT_ADDRESS, authorAddress: signer.address,
  reservedKaId, merkleRoot: new Uint8Array(32).fill(0x11), schemeVersion: 1 };
const typed = buildAuthorAttestationTypedData(commitment);
export const SIGNED_DIGEST = ethers.TypedDataEncoder.hash(typed.domain, typed.types, typed.message);

export function signedCatalogReceipt(contextGraphId: string, assertionCoordinate: string, subGraphName?: string) {
  const error = new ConfirmedCatalogObligationErrorV1({
    contextGraphId, assertionCoordinate, subGraphName,
    assertionUri: contextGraphAssertionUri(contextGraphId, signer.address, assertionCoordinate, subGraphName),
    ctx: createOperationContext('publish'), publicationLabel: 'publish',
    seal: { ...commitment, authorSchemeVersion: 1, authorAttestationR: ethers.getBytes(signer.signature.r),
      authorAttestationVS: ethers.getBytes(signer.signature.vs), finalizedAtIso: '2026-10-11T12:00:00.000Z',
      contentScopeVersion: 2, kaUal: `did:dkg:evm:31337/${signer.address}/7`, assertionVersion: '2',
      publicTripleCount: 1, privateTripleCount: 0, rootEntities: [] },
  }, { txHash: PENDING_OBLIGATION.txHash, blockNumber: 100, txIndex: 1, batchId: reservedKaId }, new Error('marker refused'));
  const receipt = confirmedCatalogObligationResponse(error)!;
  if (!subGraphName) parseConfirmedCatalogObligationRecoveryV1(receipt.recovery);
  return JSON.parse(JSON.stringify(receipt)) as typeof receipt;
}

export const SIGNED_PENDING_OBLIGATION = { ...signedCatalogReceipt('pending-obligation', 'paper'), detail: 'r'.repeat(384 * 1024) };
