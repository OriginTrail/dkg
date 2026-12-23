import { missingRecipient } from './_helpers/missing-share-recipient.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { join } from 'node:path';
import { KaPublishCommandError, prepareKaPublish, resumeKaPublish, runKaPublishLifecycle } from './_helpers/ka-publish-lifecycle.js';
import {
  openSmokeEnvironment, SIGNED_DIGEST, signedCatalogReceipt,
  PRE_SIGNED_AUTHOR_ATTESTATION,
  runCli as runPackagedCli, runPackagedStep, PENDING_OBLIGATION, SIGNED_PENDING_OBLIGATION,
  runCliInProcess as runCli,
  testInvocation,
  type SmokeCall,
  type SmokeEnvironment,
} from './knowledge-asset-cli-smoke-harness.js';

// End-to-end command sequences: the full create-to-history lifecycle and the
// document import, extraction status and async SWM share job commands. The
// stub daemon, fixtures and CLI runner are shared in
// knowledge-asset-cli-smoke-harness.ts.
describe.sequential('knowledge-asset CLI smoke', () => {
  let dkgHome: string;
  let smokeApiPort: string;
  let calls: SmokeCall[] = [];
  let smoke: SmokeEnvironment | undefined;

  beforeAll(async () => {
    smoke = await openSmokeEnvironment((call) => { calls.push(call); });
    ({ dkgHome, port: smokeApiPort } = smoke);
  });

  it('publishes the signed author’s seal when the same name also has a default seal', async () => {
    calls = [];
    const invocation = testInvocation(dkgHome, smokeApiPort);
    const invoke = (args: string[]) => runPackagedStep(args, invocation);
    const intent = await prepareKaPublish(
      invoke,
      dkgHome, 'attested', join(dkgHome, 'paper.nt'), {
        kaName: 'paper', subGraphName: 'notes', preSignedAuthorAttestation: join(dkgHome, 'attestation.json'),
      }, invocation.signal);
    expect(calls.find(call => call.url === '/api/knowledge-assets')?.body).toMatchObject({
      name: 'paper', contextGraphId: 'attested', subGraphName: 'notes', alsoShareSwm: true,
      preSignedAuthorAttestation: PRE_SIGNED_AUTHOR_ATTESTATION,
    });
    const writes = () => calls.filter(call => call.method === 'POST' && call.url.startsWith('/api/knowledge-assets'));
    expect(writes().map(call => call.url)).toEqual(['/api/knowledge-assets']);
    expect(intent.reservedKaId).toBe(BigInt(PRE_SIGNED_AUTHOR_ATTESTATION.reservedKaId));
    const result = await resumeKaPublish(invoke, intent);
    expect(writes().map(call => call.url)).toEqual(['/api/knowledge-assets', '/api/knowledge-assets/paper/vm/publish-pinned']);
    expect(writes()[1]?.body).toMatchObject({
      expectedShareOperationId: 'share-op-create',
      expectedAuthorDigest: '0x' + '77'.repeat(32),
      contextGraphId: 'attested', subGraphName: 'notes', selectedAuthorAgentAddress: PRE_SIGNED_AUTHOR_ATTESTATION.address,
    });
    expect(result).toMatchObject({
      kaId: BigInt(PRE_SIGNED_AUTHOR_ATTESTATION.reservedKaId), status: 'confirmed', txHash: '0x' + 'ab'.repeat(32),
    });
  }, 60_000);

  it('retains the signed intent and full receipt after a single pinned publish', async () => {
    calls = [];
    const invocation = testInvocation(dkgHome, smokeApiPort);
    const failure = runKaPublishLifecycle(args => runPackagedStep(args, invocation),
      dkgHome, 'pending-obligation', join(dkgHome, 'paper.nt'), {
        kaName: 'paper', preSignedAuthorAttestation: join(dkgHome, 'attestation.json'),
      }, invocation.signal);
    await expect(failure).rejects.toMatchObject({
      step: 'publish', code: 1, outcome: 'confirmed', receipt: SIGNED_PENDING_OBLIGATION,
      intent: { author: PRE_SIGNED_AUTHOR_ATTESTATION.address, reservedKaId: BigInt(PRE_SIGNED_AUTHOR_ATTESTATION.reservedKaId),
        shareOperationId: 'share-op-create', digest: SIGNED_DIGEST },
    });
    expect(calls.filter(c => c.method === 'POST' && c.url.includes('/vm/publish')).map(c => c.url))
      .toEqual(['/api/knowledge-assets/paper/vm/publish-pinned']);
  }, 60_000);

  it('preserves the packaged recovery JSON and exit status after a confirmed transaction', async () => {
    const invocation = testInvocation(dkgHome, smokeApiPort);
    const failure = await runKaPublishLifecycle(args => runPackagedStep(args, invocation),
      dkgHome, 'pending-obligation', join(dkgHome, 'paper.nt'), { kaName: 'paper' }, invocation.signal)
      .catch((error: unknown) => error);
    if (!(failure instanceof KaPublishCommandError)) throw failure;
    expect(failure.step).toBe('publish');
    expect(failure.code).toBe(1);
    expect(failure.intent).toBeUndefined();
    expect(JSON.parse(failure.stdout)).toEqual(PENDING_OBLIGATION);
    expect(failure.outcome).toBe('confirmed');
    expect(failure.receipt).toEqual(PENDING_OBLIGATION);
    expect(failure.stderr).toContain('observation');
  }, 60_000);

  it.each(['partial-create', 'failed-share'])('keeps the signed seal after %s and makes no publish request', async kaName => {
    calls = [];
    const invocation = testInvocation(dkgHome, smokeApiPort);
    const attempt = runKaPublishLifecycle(args => runPackagedStep(args, invocation), dkgHome,
      'attested', join(dkgHome, 'paper.nt'), {
        kaName, preSignedAuthorAttestation: join(dkgHome, 'attestation.json'),
      });
    const failure = await attempt.catch((error: unknown) => error);
    if (!(failure instanceof KaPublishCommandError)) throw failure;
    expect(failure).toMatchObject({ step: 'create', code: 1, outcome: 'not-submitted' });
    expect(JSON.parse(failure.stdout)).toMatchObject({
      name: kaName, created: true, swmShared: false, publishReady: false,
      authorDigest: '0x' + '77'.repeat(32), receipt: 'x'.repeat(384 * 1024),
      errors: [{ phase: 'swm-share', error: 'curator acknowledgement timed out' }],
    });
    expect(calls.filter(call => call.method === 'POST').map(call => call.url)).toEqual(['/api/knowledge-assets']);
  }, 60_000);

  it('does not offer a resume path for an unsigned draft that could be replaced', async () => {
    const commands: string[] = [];
    const run = async (args: string[]) => {
      commands.push(args[1]!);
      return { code: 0, stdout: '{}', stderr: '' };
    };
    // @ts-expect-error Exercise callers without TypeScript at the entry point.
    await expect(prepareKaPublish(run, dkgHome, 'cg', 'paper.nt')).rejects.toThrow('signed');
    await expect(resumeKaPublish(run, { kind: 'unsigned' } as never)).rejects.toThrow('signed');
    expect(commands).toEqual([]);
  });

  it.each(['null', '{"authorDigest":', '[]', '{}', JSON.stringify({ shareOperationId: 'legacy' }),
    JSON.stringify({ authorDigest: '0x' + 'ca'.repeat(32) })])('retains an incomplete signed response %s', async stdout => {
    const steps: string[] = [];
    const attempt = runKaPublishLifecycle(async args => {
      steps.push(args[1]!);
      return { code: 0, stdout, stderr: 'create warning' };
    }, dkgHome, 'attested', 'paper.nt', { preSignedAuthorAttestation: 'attestation.json' });
    await expect(attempt).rejects.toMatchObject({ step: 'create', outcome: 'not-submitted', stdout, stderr: 'create warning' });
    expect(steps).toEqual(['create']);
  });

  it('can resume the original pinned command after abort and flags uncertain submission', async () => {
    const lifetime = new AbortController();
    const authorDigest = SIGNED_DIGEST;
    const calls: string[][] = [];
    const invoke = async (args: string[]) => {
      calls.push(args);
      lifetime.abort(new Error('paused'));
      return { code: 0, stdout: JSON.stringify({ contextGraphId: 'attested', authorDigest, shareOperationId: 'op-1' }), stderr: '' };
    };
    const failure = await runKaPublishLifecycle(invoke, dkgHome, 'did:dkg:context-graph:attested', 'paper.nt', {
      subGraphName: 'notes', preSignedAuthorAttestation: 'attestation.json',
    }, lifetime.signal).catch((error: unknown) => error);
    if (!(failure instanceof KaPublishCommandError) || !failure.intent) throw failure;
    expect(failure.outcome).toBe('not-submitted');
    expect(calls).toHaveLength(1);
    const { intent } = failure;
    expect(intent).toEqual({ kind: 'signed', kaName: calls[0]![2], contextGraphId: 'attested', subGraphName: 'notes',
      reservedKaId: BigInt(PRE_SIGNED_AUTHOR_ATTESTATION.reservedKaId), author: PRE_SIGNED_AUTHOR_ATTESTATION.address,
      digest: authorDigest, shareOperationId: 'op-1' });
    const expected = ['ka', 'publish', calls[0]![2], '--context-graph-id', 'attested',
      '--sub-graph-name', 'notes', '--selected-author-agent-address', PRE_SIGNED_AUTHOR_ATTESTATION.address,
      '--expected-author-digest', authorDigest, '--expected-share-operation-id', 'op-1', '--json'];
    await resumeKaPublish(async args => {
      calls.push(args);
      const stdout = JSON.stringify({ status: 'confirmed', kaId: PRE_SIGNED_AUTHOR_ATTESTATION.reservedKaId });
      return { code: 0, stdout, stderr: '' };
    }, intent);
    expect(calls.map(args => args[1])).toEqual(['create', 'publish']);
    expect(calls[1]).toEqual(expected);
    const failed = { code: 2, stdout: 'receipt unknown', stderr: 'disconnected' };
    const error = await resumeKaPublish(async args => {
      expect(args).toEqual(expected);
      return failed;
    }, intent).catch((cause: unknown) => cause);
    if (!(error instanceof KaPublishCommandError)) throw error;
    expect(error.intent).toBe(intent);
    expect(error).toMatchObject({ ...failed, step: 'publish', outcome: 'unknown' });
    const repair = signedCatalogReceipt(intent.contextGraphId, intent.kaName, intent.subGraphName);
    expect(repair.retryAction).toBe('repair_confirmed_catalog_evidence');
    expect(repair.recovery).toBeUndefined();
    let attempts = 0;
    await expect(resumeKaPublish(async () => {
      attempts++;
      return { ...failed, stdout: JSON.stringify(repair) };
    }, intent)).rejects.toMatchObject({ intent, outcome: 'unknown', receipt: repair });
    expect(attempts).toBe(1);
    const root = { ...intent, subGraphName: undefined };
    const receipt = signedCatalogReceipt(root.contextGraphId, root.kaName);
    await expect(resumeKaPublish(async () => ({ ...failed, stdout: JSON.stringify(receipt) }), root))
      .rejects.toMatchObject({ intent: root, outcome: 'confirmed', receipt });
    const recovery = receipt.recovery!;
    for (const mismatch of [
      { version: 2 }, { assertionUri: 'urn:unrelated' }, { extra: true },
      { seal: null }, { seal: [] }, { seal: 'oops' }, { seal: { ...recovery.seal, authorAddress: 7 } },
      { contextGraphId: 'different' }, { assertionCoordinate: 'different' }, { subGraphName: 'different' },
      { transactionHash: '0x' + 'de'.repeat(32) }, { blockNumber: receipt.blockNumber + 1 },
      { seal: { ...recovery.seal, reservedKaId: String(intent.reservedKaId + 1n) } },
      { seal: { ...recovery.seal, authorAddress: '0x' + 'de'.repeat(20) } },
      { seal: { ...recovery.seal, assertionMerkleRoot: '0x' + 'cc'.repeat(32) } },
    ]) {
      const other = { ...receipt, recovery: { ...recovery, ...mismatch } };
      const result = await resumeKaPublish(async () => ({ ...failed, stdout: JSON.stringify(other) }), root)
        .catch((error: unknown) => error);
      if (!(result instanceof KaPublishCommandError)) throw new Error('Expected a failed publication');
      expect(result.intent).toBe(root);
      expect(result).toMatchObject({ outcome: 'unknown', receipt: undefined });
    }
    await expect(resumeKaPublish(async () => ({ ...failed, stdout: JSON.stringify({ ...receipt, txHash: '' }) }), intent))
      .rejects.toMatchObject({ intent, outcome: 'unknown', receipt: undefined });
    const timeout = new Error('timeout');
    await expect(resumeKaPublish(async () => { throw timeout; }, intent)).rejects.toMatchObject({
      intent, outcome: 'unknown', cause: timeout,
    });
  });

  it('never starts publish when the test finishes during create', async () => {
    const lifetime = new AbortController();
    const steps: string[] = [];
    const attempt = runKaPublishLifecycle(async args => {
      steps.push(args[1]!);
      lifetime.abort(new Error('test finished'));
      return { code: 0, stdout: '', stderr: '' };
    }, dkgHome, 'attested', 'paper.nt', {}, lifetime.signal);
    await expect(attempt).rejects.toThrow('test finished');
    expect(steps).toEqual(['create']);
  });

  afterAll(async () => {
    await smoke?.close();
  });

  it('registers the Knowledge Asset lifecycle commands in the packaged CLI', async () => {
    calls = [];
    const answer = await runPackagedCli(['ka', 'history', 'paper', '-c', 'research', '--json'], testInvocation(dkgHome, smokeApiPort));
    expect(JSON.parse(answer.stdout)).toMatchObject({ name: 'paper', state: 'swm-shared' });
    expect(calls).toContainEqual({ method: 'GET', url: '/api/knowledge-assets/paper?contextGraphId=research' });
  });

  it('prints the recipient and recovery instructions once on synchronous share failure', async () => {
    calls = [];
    const result = await runCli(['ka', 'share', 'paper', '-c', 'missing-recipient'], testInvocation(dkgHome, smokeApiPort))
      .catch((failure: { code: number; stderr: string }) => failure);
    expect(result).toMatchObject({ code: 1 });
    expect(result.stderr.trim()).toBe(missingRecipient);
    expect(calls.some(c => c.method === 'POST' && c.url === '/api/knowledge-assets/paper/swm/share')).toBe(true);
  });

  it('creates, writes, finalizes, shares, and publishes through lifecycle-native KA commands', async () => {
    calls = [];
    const invocation = testInvocation(dkgHome, smokeApiPort);
    const triples = JSON.stringify([{ subject: 'urn:company:acme', predicate: 'http://schema.org/name', object: '"Acme"' }]);

    const created = await runCli(['ka', 'create', 'paper', '--context-graph-id', 'research', '--triples', triples, '--share', '--await-curator-ack'], invocation);
    expect(created.stdout).toContain('Knowledge asset create complete:');

    const createCall = calls.find((call) => call.url === '/api/knowledge-assets');
    expect(createCall?.body).toMatchObject({
      contextGraphId: 'research',
      name: 'paper',
      alsoShareSwm: true,
      awaitCuratorAck: true,
    });
    expect(createCall?.body.alsoPublishVm).toBeUndefined();

    await runCli(['knowledge-asset', 'write', 'paper', '-c', 'research', '--subject', 'urn:company:acme', '--predicate', 'http://schema.org/description', '--object', 'Logistics'], invocation);
    await runCli(['ka', 'finalize', 'paper', '-c', 'research'], invocation);
    await runCli(['ka', 'finalize', 'paper', '-c', 'research', '--layer', 'wm'], invocation);
    await expect(runCli(['ka', 'finalize', 'paper', '-c', 'research', '--layer', 'swm'], invocation))
      .rejects.toMatchObject({ stderr: expect.stringContaining('Legacy root-scoped Knowledge Assets are read-only') });
    await expect(runCli(['ka', 'share', 'paper', '-c', 'research', '--entity', 'urn:company:acme'], invocation))
      .rejects.toMatchObject({ stderr: expect.stringContaining("unknown option '--entity'") });
    await expect(runCli(['ka', 'share', 'paper', '-c', 'research', '--skip-seal'], invocation))
      .rejects.toMatchObject({ stderr: expect.stringContaining("unknown option '--skip-seal'") });
    const shared = await runCli(['ka', 'share', 'paper', '-c', 'research', '--await-curator-ack'], invocation);
    expect(shared.stdout).toContain('Next:');
    await runCli(['ka', 'publish', 'paper', '-c', 'research', '--publish-epochs', '3', '--publisher-node-identity-id', '7'], invocation);
    await runCli(['ka', 'publish-async', 'paper', '-c', 'research', '--publish-epochs', '4',
      '--selected-author-agent-address', PRE_SIGNED_AUTHOR_ATTESTATION.address, '--json'], invocation);
    await runCli(['ka', 'pull-from', 'paper', '-c', 'research', '--layer', 'swm', '--on-conflict', 'replace', '--json'], invocation);
    await runCli(['ka', 'discard', 'paper', '-c', 'research'], invocation);
    await runCli(['ka', 'query', 'paper', '-c', 'research'], invocation);
    await runCli(['ka', 'history', 'paper', '-c', 'research'], invocation);

    expect(calls.map((call) => call.url)).toContain('/api/knowledge-assets/paper/wm/write');
    expect(calls.map((call) => call.url)).toContain('/api/knowledge-assets/paper/wm/finalize');
    expect(calls.map((call) => call.url)).toContain('/api/knowledge-assets/paper/swm/share');
    expect(calls.map((call) => call.url)).toContain('/api/knowledge-assets/paper/vm/publish');
    expect(calls.map((call) => call.url)).toContain('/api/knowledge-assets/paper/vm/publish-async');
    expect(calls.map((call) => call.url)).not.toContain('/api/knowledge-assets/publish');
    expect(calls.find((call) => call.url === '/api/knowledge-assets/paper/wm/write')?.body.quads).toEqual([
      expect.objectContaining({
        subject: 'urn:company:acme',
        predicate: 'http://schema.org/description',
        object: '"Logistics"',
      }),
    ]);
    const finalizeCalls = calls.filter((call) => call.url === '/api/knowledge-assets/paper/wm/finalize');
    expect(finalizeCalls).toHaveLength(2);
    expect(finalizeCalls.every((call) => call.body.layer === undefined)).toBe(true);
    const shareCalls = calls.filter((call) => call.url === '/api/knowledge-assets/paper/swm/share');
    expect(shareCalls[0]?.body).toMatchObject({
      contextGraphId: 'research',
      awaitCuratorAck: true,
    });
    expect(shareCalls[0]?.body.entities).toBeUndefined();
    expect(shareCalls[0]?.body.skipSeal).toBeUndefined();
    expect(calls.find((call) => call.url === '/api/knowledge-assets/paper/vm/publish')?.body.options).toMatchObject({
      publishEpochs: 3,
      publisherNodeIdentityIdOverride: '7',
    });
    expect(calls.find((call) => call.url === '/api/knowledge-assets/paper/vm/publish')?.body.options)
      .not.toHaveProperty('clearSharedMemoryAfter');
    expect(calls.find(call => call.url.endsWith('/vm/publish-async'))?.body.selectedAuthorAgentAddress)
      .toBe(PRE_SIGNED_AUTHOR_ATTESTATION.address);
    expect(calls.find((call) => call.url === '/api/knowledge-assets/paper/vm/publish-async')?.body.options).toMatchObject({
      publishEpochs: 4,
    });
    expect(calls.find((call) => call.url === '/api/knowledge-assets/paper/vm/publish-async')?.body.options)
      .not.toHaveProperty('clearSharedMemoryAfter');
    expect(calls.find((call) => call.url === '/api/knowledge-assets/paper/wm/pull-from')?.body).toMatchObject({
      layer: 'swm',
      onConflict: 'replace',
    });
  }, 60000);

  it('wraps document import, extraction status, and async SWM share job routes', async () => {
    calls = [];
    const invocation = testInvocation(dkgHome, smokeApiPort);

    await runCli(['ka', 'import-file', 'paper-doc', '-c', 'research', '--input-file', join(dkgHome, 'paper.md')], invocation);
    await runCli(['ka', 'extraction-status', 'paper-doc', '-c', 'research'], invocation);
    await runCli(['ka', 'share-async', 'paper', '-c', 'research'], invocation);
    await expect(runCli(['ka', 'share-async', 'paper', '-c', 'research', '--entity', 'urn:company:acme'], invocation))
      .rejects.toMatchObject({ stderr: expect.stringContaining("unknown option '--entity'") });
    await runCli(['ka', 'share-jobs', '-c', 'research', '--state', 'queued', '--limit', '5'], invocation);
    await runCli(['ka', 'share-job', 'share-job-1'], invocation);
    await runCli(['ka', 'cancel-share-job', 'share-job-1'], invocation);
    await runCli(['ka', 'recover-share-job', 'share-job-1'], invocation);

    const importCall = calls.find((call) => call.url === '/api/knowledge-assets/paper-doc/wm/import-file');
    expect(importCall?.contentType).toContain('multipart/form-data; boundary=');
    expect(String(importCall?.body)).toContain('name="contextGraphId"');
    expect(String(importCall?.body)).toContain('research');
    expect(calls.find((call) => call.url === '/api/knowledge-assets/paper/swm/share-async')?.body)
      .toMatchObject({ contextGraphId: 'research' });
    const shareAsyncCalls = calls.filter((call) => call.url === '/api/knowledge-assets/paper/swm/share-async');
    expect(shareAsyncCalls[0]?.body.entities).toBeUndefined();
    expect(calls.map((call) => call.url)).toContain('/api/knowledge-assets/swm/share-jobs?contextGraphId=research&state=queued&limit=5');
    expect(calls.map((call) => call.url)).toContain('/api/knowledge-assets/swm/share-jobs/share-job-1');
    expect(calls.map((call) => `${call.method} ${call.url}`)).toContain('DELETE /api/knowledge-assets/swm/share-jobs/share-job-1');
    expect(calls.map((call) => call.url)).toContain('/api/knowledge-assets/swm/share-jobs/share-job-1/recover');
  }, 60000);
});
