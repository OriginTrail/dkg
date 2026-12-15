// SPDX-License-Identifier: Apache-2.0
/**
 * OT-RFC-76: a publish refused because its author is not on the curated
 * graph's publisher list answers 403 with `AUTHOR_NOT_CONTEXT_GRAPH_PUBLISHER`,
 * whether the publisher refused it before collecting ACKs or the chain did.
 */
import { describe, expect, it } from 'vitest';
import { AuthorNotContextGraphPublisherError } from '@origintrail-official/dkg-publisher';
import {
  respondAsyncVmPublishError,
  respondAuthorNotContextGraphPublisher,
} from '../src/daemon/routes/knowledge-assets-error-mapping.js';

const AUTHOR = '0x8ba1f109551bD432803012645Ac136ddd64DBA72';

function fakeResponse() {
  const record = { status: 0, body: '' };
  const res = {
    writeHead(status: number) {
      record.status = status;
      return res;
    },
    end(body?: string) {
      if (typeof body === 'string') record.body = body;
    },
  } as any;
  return { record, res };
}

describe('respondAuthorNotContextGraphPublisher', () => {
  it("answers 403 for the publisher's refusal before ACK collection", () => {
    const { record, res } = fakeResponse();
    expect(respondAuthorNotContextGraphPublisher(res, new AuthorNotContextGraphPublisherError(42n, AUTHOR))).toBe(true);
    expect(record.status).toBe(403);
    const body = JSON.parse(record.body);
    expect(body.code).toBe('AUTHOR_NOT_CONTEXT_GRAPH_PUBLISHER');
    expect(body.error).toContain('not on the publisher list of context graph 42');
  });

  it('answers 403 for the decoded on-chain revert', () => {
    const { record, res } = fakeResponse();
    const chainRevert = Object.assign(new Error(`execution reverted: AuthorNotContextGraphPublisher(42, ${AUTHOR})`), {
      code: 'CALL_EXCEPTION',
      revert: { name: 'AuthorNotContextGraphPublisher', args: [42n, AUTHOR] },
    });
    expect(respondAuthorNotContextGraphPublisher(res, chainRevert)).toBe(true);
    expect(record.status).toBe(403);
    expect(JSON.parse(record.body).code).toBe('AUTHOR_NOT_CONTEXT_GRAPH_PUBLISHER');
  });

  it('leaves every other error to the next mapping', () => {
    const { record, res } = fakeResponse();
    const senderGate = Object.assign(new Error('UnauthorizedPublisher(42, 0x01)'), {
      revert: { name: 'UnauthorizedPublisher' },
    });
    expect(respondAuthorNotContextGraphPublisher(res, senderGate)).toBe(false);
    expect(respondAuthorNotContextGraphPublisher(res, new Error('boom'))).toBe(false);
    expect(respondAuthorNotContextGraphPublisher(res, undefined)).toBe(false);
    expect(record.status).toBe(0);
  });

  it('answers 403 from the async publish route, before and after enqueue', () => {
    for (const phase of ['pre-enqueue', 'enqueue'] as const) {
      const { record, res } = fakeResponse();
      respondAsyncVmPublishError(res, new AuthorNotContextGraphPublisherError(42n, AUTHOR), phase);
      expect(record.status).toBe(403);
      expect(JSON.parse(record.body).code).toBe('AUTHOR_NOT_CONTEXT_GRAPH_PUBLISHER');
    }
  });
});
