import * as synchronousShare from '../src/daemon/routes/durable-synchronous-share.js';
import { DurableShareFailure } from '../src/daemon/routes/durable-share-failure.js';
import { missingRecipient, recipient } from './_helpers/missing-share-recipient.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PROMOTE_RECOVERY_REASONS, WorkspaceAgentEncryptionKeyMissingError, createPromoteRetryableFailure } from '@origintrail-official/dkg-publisher';
import { USER_AUTHORED_TRUST_LEVEL_CODE, UserAuthoredTrustLevelError } from '@origintrail-official/dkg-core';
import { tagPromoteError } from '@origintrail-official/dkg-publisher';
import { StoreInternalLimitError, StoreSchedulerBusyError } from '@origintrail-official/dkg-storage';
import { handleKnowledgeAssetsRoutes } from '../src/daemon/routes/knowledge-assets.js';
import { respondAssertionCodeError, respondAssertionError } from '../src/daemon/routes/knowledge-assets-error-mapping.js';
import type { RequestContext } from '../src/daemon/routes/context.js';
import { requestAuthentication } from './_helpers/request-authentication.js';
import { inventoryHandoffPendingFailure } from '../../agent/src/internal/promote/inventory-recovery-failure.js';

import { withDurableShareOwner } from './_helpers/durable-share-owner.js';
import { daemonState } from '../src/daemon/state.js';
import type { OxigraphStore } from '@origintrail-official/dkg-storage';
const shareStores: OxigraphStore[] = [];
afterEach(async () => {
  daemonState.promoteWorkerAvailable = false;
  await Promise.all(shareStores.splice(0).map(store => store.close()));
});

function fakeResponse() {
  const record = { status: 0, body: '', ended: false, headers: {} as Record<string, string> };
  const res = {
    writeHead(status: number, headers?: Record<string, string>) {
      record.status = status;
      if (headers) Object.assign(record.headers, headers);
      return res;
    },
    end(body?: string) {
      if (typeof body === 'string') record.body = body;
      record.ended = true;
    },
  } as any;
  return { record, res };
}

/** The error a share raises when a prerequisite read is unavailable, as the engine builds it. */
function shareRecipientOutage(): { failure: any; cause: Error } {
  const cause = Object.assign(
    new Error('Context graph "cg" private authority changed while recipient keys were resolving'),
    {
      code: 'CONTEXT_GRAPH_AUTHORITY_UNAVAILABLE',
      reason: 'chain-participant-authority-unavailable',
      detail: 'retry recipient resolution against the current private authority',
    },
  );
  const failure = tagPromoteError('encodeWorkspaceGossipPayload', createPromoteRetryableFailure(cause));
  return { failure, cause };
}

/** The daemon log lines one response wrote, parsed. */
function loggedEvents(stderr: { mock: { calls: unknown[][] } }): Array<Record<string, unknown>> {
  return stderr.mock.calls
    .map(([line]) => String(line))
    .filter((line) => line.startsWith('[DKG-Daemon] '))
    .map((line) => JSON.parse(line.slice('[DKG-Daemon] '.length)));
}

describe('knowledge-assets mutation error mapping', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([
    { failure: () => new Error('ordinary safe failure'), status: 500 },
    { failure: () => new StoreSchedulerBusyError('queue_wait_timeout', 'normal', 'publisher.promote', { storeOperation: 'query' }), status: 503 },
  ])('formats one stage at the ordinary $status response boundary while preserving its contract', ({ failure, status }) => {
    const error = failure();
    const originalMessage = error.message;
    const plain = fakeResponse();
    respondAssertionError(plain.res, error);
    const expected = JSON.parse(plain.record.body);
    tagPromoteError('assertionScopedQuads', error);
    tagPromoteError('encodeWorkspaceGossipPayload', error);
    const tagged = fakeResponse();
    respondAssertionError(tagged.res, error);
    expect(tagged.record.status).toBe(status);
    expect(tagged.record.headers).toEqual(plain.record.headers);
    if (status === 503) expect(tagged.record.headers['Retry-After']).toBe('1');
    expect(JSON.parse(tagged.record.body)).toEqual({ ...expected, error: `[promote:assertionScopedQuads] ${expected.error}` });
    expect(error.message).toBe(originalMessage);
  });

  async function createAndShare(error: Error) {
    const promote = vi.fn(async () => { throw error; });
    const agent = withDurableShareOwner({
      probeContextGraphWritePreflight: async () => ({ storeAvailable: true, exists: true,
        hasLocalContent: true, declarationFound: true, accessPolicy: 'public', callerAuthorized: true }),
      assertion: {
        history: async () => null, create: async () => 'urn:assertion', write: async () => {},
        finalize: async () => ({ merkleRoot: new Uint8Array(32), authorAddress: `0x${'11'.repeat(20)}` }),
        promote,
      },
    }, shareStores);
    const { record, res } = fakeResponse();
    const url = new URL('http://localhost/api/knowledge-assets');
    await handleKnowledgeAssetsRoutes({ url, path: url.pathname, res, agent,
      req: { method: 'POST', url: url.pathname, __dkgPrebufferedBody: Buffer.from(JSON.stringify({
        contextGraphId: 'cg-1', name: 'one-shot', alsoShareSwm: true,
        quads: [{ subject: 'urn:s', predicate: 'urn:p', object: '"value"' }],
      })) }, authentication: requestAuthentication({ kind: 'anonymous' }),
    } as unknown as RequestContext);
    return { record, promote };
  }

  it('preserves the sealed asset and pending recovery when the share exceeds a store limit', async () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const cause = new StoreInternalLimitError('STORE_GRAPH_CATALOG_MAX_BYTES', 10, 20);
    const share = vi.spyOn(synchronousShare, 'durableSynchronousShare')
      .mockRejectedValueOnce(new DurableShareFailure(cause, { state: 'pending', jobId: 'pending-share' }));
    const { record } = await createAndShare(cause);
    expect(share).toHaveBeenCalledOnce();
    expect(record.status, record.body).toBe(503);
    expect(record.headers['Retry-After']).toBe('1');
    expect(JSON.parse(record.body)).toMatchObject({
      code: 'STORE_INTERNAL_LIMIT', created: true, sealed: true, partial: true, retryable: true,
      retryKnowledgeAssetName: 'one-shot', failedPhase: 'swm-share', recoveryState: 'pending',
      recoveryJobId: 'pending-share', recoveryStatusUrl: '/api/knowledge-assets/swm/share-jobs/pending-share',
    });
    expect(stderr.mock.calls.filter(([line]) => String(line).includes('STORE_INTERNAL_LIMIT'))).toHaveLength(1);
  });

  it('preserves one sanitized stage in a terminal one-shot HTTP 207 response', async () => {
    const error = new Error('Scoped assertion read failed at https://rpc.example/private-token');
    const originalMessage = error.message;
    tagPromoteError('assertionScopedQuads', error);
    const { record, promote } = await createAndShare(error);
    expect(promote).toHaveBeenCalledOnce();
    expect(record.status, record.body).toBe(207);
    expect(JSON.parse(record.body)).toMatchObject({ status: 'wm-sealed', sealed: true, publishReady: false,
      recoveryState: 'inspection-required', retryable: false,
      errors: [{ phase: 'swm-share', error: '[promote:assertionScopedQuads] Scoped assertion read failed at [rpc]' }],
    });
    expect(record.body).not.toContain('private-token');
    expect(error.message).toBe(originalMessage);
  });

  it.each(['KA_ASSERTION_ALREADY_FINALIZED', 'ASSERTION_EMPTY', 'KA_SLOT_ALREADY_CLAIMED', 'KA_RESERVED_ID_MISMATCH'])('keeps the %s conflict mapping', (code) => {
    const { record, res } = fakeResponse();
    respondAssertionError(res, { code, message: 'caller precondition' });
    expect(record.status).toBe(409);
    expect(JSON.parse(record.body)).toEqual({ code, error: 'caller precondition' });
    const direct = fakeResponse();
    expect(respondAssertionCodeError(direct.res, { code, message: 'caller precondition' })).toBe(true);
    expect(direct.record.status).toBe(409);
    expect(JSON.parse(direct.record.body)).toEqual(JSON.parse(record.body));
  });

  it.each([
    { scenario: 'extra path segment', suffix: '/extra', status: 404 },
    { scenario: 'malformed guard', suffix: '', status: 400 },
    { scenario: 'different author', suffix: '', status: 403 },
    { scenario: 'stale predecessor', suffix: '', status: 409 },
  ])('guarded finalize refuses $scenario at the proper boundary', async ({ scenario, suffix, status }) => {
    const author = '0x' + '11'.repeat(20);
    const caller = scenario === 'different author' ? '0x' + '22'.repeat(20) : author;
    const root = '0x' + 'aa'.repeat(32);
    const guard = {
      expectedAuthorAddress: author,
      expectedWmAssertionGraph: 'urn:example:working-graph',
      expectedPredecessor: { reservedUal: `did:dkg:mock:31337/${author}/1`, swmAssertionRoot: root },
      expectedTarget: { merkleRoot: root, publicTripleCount: 1, privateTripleCount: 0 },
    };
    const finalize = vi.fn().mockRejectedValue(Object.assign(new Error('Finalize preconditions no longer match this draft'),
      { code: 'FINALIZE_PRECONDITION_FAILED' }));
    const url = new URL('http://localhost/api/knowledge-assets/asset/wm/finalize-guarded' + suffix);
    const { record, res } = fakeResponse();
    await handleKnowledgeAssetsRoutes({
      url, path: url.pathname, res,
      req: { method: 'POST', url: url.pathname, __dkgPrebufferedBody: Buffer.from(JSON.stringify({
        contextGraphId: 'cg-1', ...(scenario === 'malformed guard' ? {} : guard),
      })) },
      authentication: requestAuthentication({ kind: 'agent', agentAddress: caller }),
      agent: {
        probeContextGraphWritePreflight: async () => ({ storeAvailable: true, exists: true, hasLocalContent: true,
          declarationFound: true, accessPolicy: 'public', callerAuthorized: true }),
        assertion: { finalize },
      },
    } as unknown as RequestContext);
    expect(record.status, record.body).toBe(status);
    if (status === 409) {
      expect(finalize).toHaveBeenCalledWith('cg-1', 'asset', expect.objectContaining({ guard }));
      expect(JSON.parse(record.body)).toEqual({ code: 'FINALIZE_PRECONDITION_FAILED', error: 'Finalize preconditions no longer match this draft' });
    } else {
      expect(finalize).not.toHaveBeenCalled();
    }
  });

  it('answers user-authored trust metadata with 400, not 500', () => {
    const error = new UserAuthoredTrustLevelError('urn:a');
    const { record, res } = fakeResponse();
    respondAssertionError(res, error);
    expect(record.status).toBe(400);
    expect(JSON.parse(record.body)).toEqual({ code: USER_AUTHORED_TRUST_LEVEL_CODE, error: error.message });
  });

  it('leaves unknown codes to the route-specific fallback without writing a response', () => {
    const { record, res } = fakeResponse();
    expect(respondAssertionCodeError(res, { code: 'toString', message: 'unknown' })).toBe(false);
    expect(record).toMatchObject({ status: 0, body: '', ended: false });
  });

  it.each([
    ['CURATOR_REJECTED', 409, 'rejected'],
    ['CURATOR_UNCONFIRMED', 503, 'unconfirmed'],
  ])('keeps %s response details', (code, status, curatorDelivery) => {
    const { record, res } = fakeResponse();
    respondAssertionError(res, { code, message: 'curator outcome', contextGraphId: 'cg' });
    expect(record.status).toBe(status);
    expect(JSON.parse(record.body)).toEqual({ code, error: 'curator outcome', curatorDelivery, contextGraphId: 'cg' });
  });

  it('does not map inherited object-property names as error codes', () => {
    const { record, res } = fakeResponse();
    respondAssertionError(res, { code: 'toString', message: 'store damage' });
    expect(record.status).toBe(500);
  });

  it.each(['draft', 'InvalidAddresses', 'UnsafeImports'])('keeps damaged lifecycle records for %s as typed server failures', (name) => {
    const { record, res } = fakeResponse();
    const message = `Assertion "${name}" has a corrupt Working Memory lifecycle record`;
    respondAssertionError(res, { code: 'KA_WM_LIFECYCLE_CORRUPT', message });
    expect(record.status).toBe(500);
    expect(JSON.parse(record.body)).toEqual({ error: message, code: 'KA_WM_LIFECYCLE_CORRUPT' });
  });

  it.each(['KA_PROMOTE_RECOVERY_REQUIRED', 'PROMOTE_POST_COMMIT_FAILURE'])('keeps %s recovery coordinates consistent', (code) => {
    for (const context of [undefined, { contextGraphId: 'cg', name: 'same-asset', phase: 'share', subGraphName: 'sub' }]) {
      const { record, res } = fakeResponse();
      respondAssertionError(res, { code, message: 'recovery needed' }, context);
      const body = JSON.parse(record.body);
      expect(record.status).toBe(code === 'KA_PROMOTE_RECOVERY_REQUIRED' ? 409 : 503);
      expect(body).toMatchObject({ code, error: 'recovery needed', retryAction: 'resume_existing_knowledge_asset', retryPhase: 'swm-share' });
      if (context) expect(body).toMatchObject({ contextGraphId: 'cg', retryKnowledgeAssetName: 'same-asset', subGraphName: 'sub' });
      else expect(body).not.toHaveProperty('contextGraphId');
      if (code === 'PROMOTE_POST_COMMIT_FAILURE') expect(body.retryable).toBe(true);
      else expect(body).not.toHaveProperty('retryable');
    }
  });

  it.each(PROMOTE_RECOVERY_REASONS)('adds the failed recovery check %s to the 409 and the log event', (recoveryReason) => {
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const { record, res } = fakeResponse();
    const context = { contextGraphId: 'cg', name: 'same-asset', phase: 'wm-pull-from' };
    respondAssertionError(res, { code: 'KA_PROMOTE_RECOVERY_REQUIRED', message: 'recovery needed', recoveryReason }, context);
    expect(record.status).toBe(409);
    expect(JSON.parse(record.body)).toEqual({
      code: 'KA_PROMOTE_RECOVERY_REQUIRED', error: 'recovery needed', recoveryReason,
      retryAction: 'resume_existing_knowledge_asset', retryPhase: 'swm-share',
      contextGraphId: 'cg', retryKnowledgeAssetName: 'same-asset',
    });
    expect(loggedEvents(stderr)).toEqual([
      { event: 'knowledge_asset_recovery_required', code: 'KA_PROMOTE_RECOVERY_REQUIRED', recoveryReason, ...context },
    ]);
  });

  it.each([undefined, 'some-other-check', `0x${'ab'.repeat(32)}`, { toString: () => 'swm-head-missing' }])(
    'leaves a recovery reason outside the closed set out of the 409 and the log event (%s)', (recoveryReason) => {
      const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
      const { record, res } = fakeResponse();
      respondAssertionError(res, { code: 'KA_PROMOTE_RECOVERY_REQUIRED', message: 'recovery needed', recoveryReason });
      expect(record.status).toBe(409);
      expect(JSON.parse(record.body)).toEqual({ code: 'KA_PROMOTE_RECOVERY_REQUIRED', error: 'recovery needed',
        retryAction: 'resume_existing_knowledge_asset', retryPhase: 'swm-share' });
      expect(loggedEvents(stderr)).toEqual([{ event: 'knowledge_asset_recovery_required', code: 'KA_PROMOTE_RECOVERY_REQUIRED' }]);
    });

  it('returns an actionable retry for a committed share whose pointer stamp failed', () => {
    const { record, res } = fakeResponse();
    respondAssertionError(res, {
      code: 'PROMOTE_POST_COMMIT_FAILURE',
      message: 'A promote post-commit step failed after Shared Memory was committed',
      cause: new Error('store connection reset'),
    }, { contextGraphId: 'cg', name: 'same-asset', phase: 'share' });
    expect(record.status).toBe(503);
    expect(JSON.parse(record.body)).toMatchObject({
      code: 'PROMOTE_POST_COMMIT_FAILURE', retryable: true,
      retryAction: 'resume_existing_knowledge_asset', retryPhase: 'swm-share',
      contextGraphId: 'cg', retryKnowledgeAssetName: 'same-asset',
    });

  });

  it.each([
    ['SNAPSHOT_STORAGE_CAPACITY', 'the node has less free disk space than it keeps in reserve', 'Insufficient capacity: 12 bytes available'],
    ['DISK_FULL', "the node's disk is full", "ENOSPC: no space left on device, open '/srv/node-home/snapshot.nq.tmp'"],
  ])('names the lack of room behind a committed share beside the code: %s', (causeCode, words, message) => {
    const { record, res } = fakeResponse();
    const cause = Object.assign(new Error(message), { code: causeCode === 'DISK_FULL' ? 'ENOSPC' : causeCode });
    respondAssertionError(res, {
      code: 'PROMOTE_POST_COMMIT_FAILURE',
      message: 'A promote post-commit step failed after Shared Memory was committed',
      cause: Object.assign(new Error('inner step'), { cause }),
    }, { contextGraphId: 'cg', name: 'same-asset', phase: 'share' });
    expect(record.status).toBe(503);
    expect(JSON.parse(record.body)).toEqual({
      code: 'PROMOTE_POST_COMMIT_FAILURE', causeCode, retryable: true,
      error: `A promote post-commit step failed after Shared Memory was committed: ${words}`,
      retryAction: 'resume_existing_knowledge_asset', retryPhase: 'swm-share',
      contextGraphId: 'cg', retryKnowledgeAssetName: 'same-asset',
    });
  });

  describe('a share whose prerequisite is temporarily unavailable', () => {
    it('answers a retryable 503 that names the asset to share again', () => {
      const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
      const { failure } = shareRecipientOutage();
      const { record, res } = fakeResponse();

      respondAssertionError(res, failure, {
        contextGraphId: 'cg', name: 'same-asset', phase: 'swm-share', subGraphName: 'sub',
      });

      expect(record.status).toBe(503);
      expect(record.headers['Retry-After']).toBe('1');
      expect(JSON.parse(record.body)).toMatchObject({
        code: 'PROMOTE_RETRYABLE_FAILURE',
        error: '[promote:encodeWorkspaceGossipPayload] A promote prerequisite is temporarily unavailable',
        retryable: true,
        retryAction: 'resume_existing_knowledge_asset',
        retryPhase: 'swm-share',
        contextGraphId: 'cg',
        retryKnowledgeAssetName: 'same-asset',
        subGraphName: 'sub',
      });
      expect(stderr).toHaveBeenCalled();
    });

    it('logs a full disk under the same code as the answer', () => {
      const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
      const { record, res } = fakeResponse();
      respondAssertionError(res, {
        code: 'PROMOTE_RETRYABLE_FAILURE', message: 'A promote prerequisite is temporarily unavailable',
        cause: Object.assign(new Error('write failed'), { code: 'ENOSPC' }),
      }, { contextGraphId: 'cg', name: 'same-asset', phase: 'swm-share' });
      expect(JSON.parse(record.body).causeCode).toBe('DISK_FULL');
      expect(loggedEvents(stderr)).toMatchObject([
        { event: 'knowledge_asset_share_prerequisite_unavailable', causeCode: 'DISK_FULL' },
      ]);
    });

    it('does not report that nothing started, because the draft is already sealed', () => {
      vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
      const { record, res } = fakeResponse();

      respondAssertionError(res, shareRecipientOutage().failure, {
        contextGraphId: 'cg', name: 'same-asset', phase: 'swm-share',
      });

      const body = JSON.parse(record.body);
      expect(body).not.toHaveProperty('outcome');
      expect(body).not.toHaveProperty('subGraphName');
    });

    it('answers without coordinates when the route supplied none', () => {
      vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
      const { record, res } = fakeResponse();

      respondAssertionError(res, shareRecipientOutage().failure);

      expect(record.status).toBe(503);
      expect(record.headers['Retry-After']).toBe('1');
      const body = JSON.parse(record.body);
      expect(body).toMatchObject({
        code: 'PROMOTE_RETRYABLE_FAILURE', retryable: true,
        retryAction: 'resume_existing_knowledge_asset', retryPhase: 'swm-share',
      });
      expect(body).not.toHaveProperty('contextGraphId');
      expect(body).not.toHaveProperty('retryKnowledgeAssetName');
    });

    it('logs which prerequisite failed and keeps the cause text out of the log and the answer', () => {
      const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
      const { failure, cause } = shareRecipientOutage();
      const { record, res } = fakeResponse();

      respondAssertionError(res, failure, { contextGraphId: 'cg', name: 'same-asset', phase: 'swm-share' });

      expect(loggedEvents(stderr)).toEqual([{
        event: 'knowledge_asset_share_prerequisite_unavailable',
        code: 'PROMOTE_RETRYABLE_FAILURE',
        step: 'encodeWorkspaceGossipPayload',
        causeCode: 'CONTEXT_GRAPH_AUTHORITY_UNAVAILABLE',
        causeReason: 'chain-participant-authority-unavailable',
        contextGraphId: 'cg',
        name: 'same-asset',
        phase: 'swm-share',
      }]);
      const written = stderr.mock.calls.map(([line]) => String(line)).join('');
      expect(written).not.toContain(cause.message);
      expect(written).not.toContain('retry recipient resolution');
      expect(record.body).not.toContain(cause.message);
      expect(record.body).not.toContain('chain-participant-authority-unavailable');
    });

    it.each(['inactive-lane', 'authority-transition', 'projection-admission', 'confirmed-ownership'] as const)(
      'logs the pending inventory handoff step %s as closed-set tokens', (reason) => {
        const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
        const { record, res } = fakeResponse();

        respondAssertionError(res, inventoryHandoffPendingFailure(reason, `inventory handoff pending: ${reason}`),
          { contextGraphId: 'cg', name: 'same-asset', phase: 'swm-share' });

        expect(record.status).toBe(503);
        expect(loggedEvents(stderr)).toEqual([expect.objectContaining({
          code: 'PROMOTE_RETRYABLE_FAILURE', causeCode: 'SWM_INVENTORY_HANDOFF_PENDING', causeReason: reason,
        })]);
        expect(record.body).not.toContain('inventory handoff pending');
      });

    it.each([
      ['no cause', undefined],
      ['a cause that is not an object', 'store connection reset'],
      ['a cause whose identity is not a plain token', {
        code: 'https://rpc.example/v2/SECRETKEY', reason: 'timed out after 2500ms',
      }],
      ['a cause whose identity is not a string', { code: 503, reason: null }],
      ['a cause whose fields throw', new Proxy({}, { get() { throw new Error('hostile getter'); } })],
    ])('logs no cause identity for %s', (_label, cause) => {
      const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
      const { record, res } = fakeResponse();

      respondAssertionError(res, {
        code: 'PROMOTE_RETRYABLE_FAILURE',
        message: 'A promote prerequisite is temporarily unavailable',
        cause,
      });

      expect(record.status).toBe(503);
      expect(loggedEvents(stderr)).toEqual([{
        event: 'knowledge_asset_share_prerequisite_unavailable',
        code: 'PROMOTE_RETRYABLE_FAILURE',
        step: 'unknown',
      }]);
    });

    it.each([
      'transport-unavailable', 'transport-changed', 'revision-moved', 'recipient-set-changed',
    ])('logs the closed recipient authority site %s without changing the response', (site) => {
      const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
      const { failure, cause } = shareRecipientOutage();
      Object.assign(cause, { site });
      const { record, res } = fakeResponse();
      respondAssertionError(res, failure);
      expect(loggedEvents(stderr)).toEqual([expect.objectContaining({ causeSite: site })]);
      expect(record.status).toBe(503);
      expect(record.headers['Retry-After']).toBe('1');
      expect(record.body).not.toContain(site);
    });

    it.each([
      ['an unknown plain token', { site: 'private-recipient-key' }],
      ['raw dependency text', { site: 'https://rpc.example/SECRET' }],
      ['a non-string', { site: 42 }],
      ['a throwing getter', Object.defineProperty({}, 'site', { get() { throw new Error('SECRET'); } })],
    ])('omits recipient site for %s', (_label, siteFields) => {
      const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
      const { failure, cause } = shareRecipientOutage();
      Object.defineProperties(cause, Object.getOwnPropertyDescriptors(siteFields));
      const { record, res } = fakeResponse();
      respondAssertionError(res, failure);
      expect(record.status).toBe(503);
      expect(loggedEvents(stderr)[0]).not.toHaveProperty('causeSite');
      expect(stderr.mock.calls.map(([line]) => String(line)).join('')).not.toContain('SECRET');
      expect(record.body).not.toContain('SECRET');
    });
    it.each([undefined, 'STORE_SCHEDULER_BUSY'])('omits a recognized site for unrelated cause code %s', (code) => {
      const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
      const { failure, cause } = shareRecipientOutage();
      Object.assign(cause, { code, site: 'revision-moved' });
      const { record, res } = fakeResponse();
      respondAssertionError(res, failure);
      expect(record.status).toBe(503);
      expect(loggedEvents(stderr)[0]).not.toHaveProperty('causeSite');
      expect(record.body).not.toContain('revision-moved');
    });
    it('reports an untagged or non-text message as an unknown step', () => {
      const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
      const { record, res } = fakeResponse();

      respondAssertionError(res, { code: 'PROMOTE_RETRYABLE_FAILURE', message: undefined });

      expect(record.status).toBe(503);
      expect(JSON.parse(record.body)).toMatchObject({ code: 'PROMOTE_RETRYABLE_FAILURE', retryable: true });
      expect(loggedEvents(stderr)).toEqual([{
        event: 'knowledge_asset_share_prerequisite_unavailable',
        code: 'PROMOTE_RETRYABLE_FAILURE',
        step: 'unknown',
      }]);
    });

    it.each(['outage', 'missing-key'])('serializes %s on POST /api/knowledge-assets/:name/swm/share', async mode => {
      vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
      const promote = vi.fn(async () => {
        if (mode === 'missing-key') throw new WorkspaceAgentEncryptionKeyMissingError([recipient], missingRecipient);
        throw shareRecipientOutage().failure;
      });
      const agent = {
        // A write preflight that accepts the graph, so the route reaches the share.
        probeContextGraphWritePreflight: async () => ({
          storeAvailable: true,
          exists: true,
          hasLocalContent: true,
          declarationFound: true,
          accessPolicy: 'public',
          callerAuthorized: true,
        }),
        assertion: { promote },
      };
      withDurableShareOwner(agent, shareStores);
      const { record, res } = fakeResponse();
      const rawPath = '/api/knowledge-assets/shared-right-after-registration/swm/share';
      const url = new URL(`http://127.0.0.1${rawPath}`);
      const req: any = {
        method: 'POST',
        url: rawPath,
        __dkgPrebufferedBody: Buffer.from(JSON.stringify({ contextGraphId: 'cg-1', subGraphName: 'documents' })),
      };

      await handleKnowledgeAssetsRoutes({
        req,
        res,
        agent,
        path: url.pathname,
        url,
        authentication: requestAuthentication({ kind: 'anonymous' }),
      } as unknown as RequestContext);

      expect(promote).toHaveBeenCalledTimes(1);
      if (mode === 'missing-key') {
        const { error } = JSON.parse(record.body);
        expect(record.status).toBe(500);
        expect(error).toBe(missingRecipient);
        return;
      }
      expect(record.status).toBe(503);
      expect(record.headers['Retry-After']).toBe('1');
      expect(JSON.parse(record.body)).toMatchObject({
        code: 'PROMOTE_RETRYABLE_FAILURE',
        error: '[promote:encodeWorkspaceGossipPayload] A promote prerequisite is temporarily unavailable',
        retryable: true,
        retryAction: 'resume_existing_knowledge_asset',
        retryPhase: 'swm-share',
        contextGraphId: 'cg-1',
        retryKnowledgeAssetName: 'shared-right-after-registration',
        subGraphName: 'documents',
      });
    });
  });

  it.each([
    ['KA_NOT_FOUND', 'wm-discard', 404, { code: 'KA_NOT_FOUND' }],
    ['LEGACY_KA_READ_ONLY', 'wm-discard', 409, { code: 'LEGACY_KA_READ_ONLY' }],
    ['LEGACY_KA_READ_ONLY', 'wm-import-file', 409, { code: 'LEGACY_KA_READ_ONLY' }],
    ['LEGACY_KA_READ_ONLY', 'wm-write', 409, { code: 'LEGACY_KA_READ_ONLY' }],
    ['LEGACY_KA_READ_ONLY', 'wm-finalize', 409, { code: 'LEGACY_KA_READ_ONLY' }],
    ['LEGACY_KA_READ_ONLY', 'swm-share', 409, { code: 'LEGACY_KA_READ_ONLY' }],
  ])('answers %s in %s with %i', (code, phase, status, typed) => {
    const { record, res } = fakeResponse();
    respondAssertionError(res, { code, message: 'the reason' }, { contextGraphId: 'cg', name: 'a', phase });
    expect(record.status).toBe(status);
    expect(JSON.parse(record.body)).toEqual({ error: 'the reason', ...typed });
  });

  it('maps an inactive WM discard precondition to a typed conflict', () => {
    const { record, res } = fakeResponse();
    // The message the engine throws (assertWorkingMemoryLifecycleMutable).
    const message = 'Assertion "shared-ka" is not an active Working Memory draft; reopen it with wm/pull-from before changing it';
    respondAssertionError(res, { code: 'KA_WM_LIFECYCLE_REQUIRED', message });

    expect(record.status).toBe(409);
    expect(record.ended).toBe(true);
    expect(JSON.parse(record.body)).toEqual({
      error: message,
      code: 'KA_WM_LIFECYCLE_REQUIRED',
    });
  });
});
