/** Answers for several assets travel compressed between nodes that both know it, and plain otherwise. */
import { gzipSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildSyncRequestEnvelope, type SyncRequestEnvelope } from '../src/sync/auth/request-build.js';
import { responseEncodingNamedBy } from '../src/sync/auth/pipe-request-tail.js';
import { resolveSyncResponderRequestProfile } from '../src/sync/responder/page-framing-policy.js';
import { decodeNegotiatedExactSyncResponse, encodeResolvedExactSyncResponse, isExactSyncGzipFrame, resolveExactSyncPageGzip,
} from '../src/sync/wire-compression.js';
import { createMember, stopMembers } from './_helpers/vm-recovery-member.js';
import { parseOldSyncRequest } from './fixtures/sync-request-parser-10.0.20.fixture.js';

/** While `refusals` are left, no codec of this node is free to unpack a page. */
const codecs = vi.hoisted(() => ({ refusals: 0, asked: 0, onAsked: undefined as undefined | (() => void) }));
vi.mock('@origintrail-official/dkg-core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@origintrail-official/dkg-core')>();
  return { ...actual, gunzipBounded: async (...args: Parameters<typeof actual.gunzipBounded>) => {
    codecs.asked += 1; codecs.onAsked?.();
    if (codecs.refusals > 0) { codecs.refusals -= 1; throw new actual.BoundedGzipCapacityError(); }
    return actual.gunzipBounded(...args);
  } };
});
beforeEach(() => { Object.assign(codecs, { refusals: 0, asked: 0, onAsked: undefined }); vi.stubEnv('DKG_EXACT_BATCH_STREAM_ENABLED', '0'); });
afterEach(async () => { await stopMembers(); vi.unstubAllEnvs(); vi.restoreAllMocks(); });

const upTo = (count: number, from = 0) => Array.from({ length: count - from }, (_, index) => index + from);
const several = (request: SyncRequestEnvelope) => (request.assetUals?.length ?? 0) > 1;
const text = async (bytes: Uint8Array) => new TextDecoder().decode((await decodeNegotiatedExactSyncResponse(bytes, { allowCompression: true })).bytes);
const plainSeveral = (request: SyncRequestEnvelope) => several(request) ? { responseEncoding: undefined } : {};
const PAGE = { responseEncoding: 'gzip-nquads-v1', phase: 'data', includeSharedMemory: false, assetUals: ['urn:a', 'urn:b'] } as const;

function frame(content: Uint8Array): Uint8Array {
  const body = gzipSync(content);
  const bytes = new Uint8Array(20 + body.byteLength);
  bytes.set(new TextEncoder().encode('DKGZQ01\n'));
  const view = new DataView(bytes.buffer);
  view.setUint32(8, content.byteLength); view.setUint32(12, content.filter((byte) => byte === 10).length); view.setUint32(16, body.byteLength);
  bytes.set(body, 20);
  return bytes;
}

describe('between two nodes', () => {
  it('compresses the pages for several assets, and they say what the plain ones say', async () => {
    const pages: { phase?: string; compressed: boolean }[] = [];
    const m = await createMember({ assets: 10, answer: async (request, own) => {
      const answer = await own();
      if (several(request) && answer.byteLength > 0) {
        pages.push({ phase: request.phase, compressed: isExactSyncGzipFrame(answer) });
        expect(await text(answer)).toBe(await text(await own({ responseEncoding: undefined })));
      }
      return answer;
    } });
    await m.pass();
    expect(await m.held()).toEqual(upTo(10));
    expect(m.asked()).toEqual([[0], upTo(10, 1)]);
    expect(pages).toEqual([{ phase: 'meta', compressed: true }, { phase: 'data', compressed: true }]);
  });

  it('takes the plain answer of an owner that knows it for one asset only', async () => {
    const plain: boolean[] = [];
    const m = await createMember({ assets: 10, answer: async (request, own) => {
      const answer = await own(plainSeveral(request));
      if (several(request)) plain.push(!isExactSyncGzipFrame(answer));
      return answer;
    } });
    await m.pass();
    expect(await m.held()).toEqual(upTo(10));
    expect(m.asked()).toEqual([[0], upTo(10, 1)]);
    expect(plain.length).toBeGreaterThan(0);
    expect(plain.every(Boolean)).toBe(true);
  });

  it('answers a member that does not name the encoding plain, and otherwise the same', async () => {
    const answers: { named: boolean; compressed: boolean; content: string }[] = [];
    const m = await createMember({ assets: 10, answer: async (request, own) => {
      const plain = await own(plainSeveral(request));
      if (!several(request) || plain.byteLength === 0) return plain;
      const named = await own();
      answers.push({ named: false, compressed: isExactSyncGzipFrame(plain), content: new TextDecoder().decode(plain) },
        { named: true, compressed: isExactSyncGzipFrame(named), content: await text(named) });
      return plain;
    } });
    await m.pass();
    expect(await m.held()).toEqual(upTo(10));
    expect(answers.map(({ named, compressed }) => [named, compressed])).toEqual([[false, false], [true, true], [false, false], [true, true]]);
    expect(answers[1]!.content).toBe(answers[0]!.content);
    expect(answers[3]!.content).toBe(answers[2]!.content);
  });

  it('sends ten small assets in no more bytes than one by one', async () => {
    const bytesOf = async (asIf: (request: SyncRequestEnvelope) => Partial<SyncRequestEnvelope>, oneByOne = false) => {
      let bytes = 0;
      const m = await createMember({ assets: 10, rowsOf: () => 45, answer: async (request, own) => {
        const answer = await own(asIf(request));
        bytes += answer.byteLength;
        return answer;
      } });
      if (oneByOne) vi.spyOn(m.chain, 'getKnowledgeAssetUpdateContext').mockRejectedValue(new Error('no size'));
      await m.pass();
      expect(await m.held()).toEqual(upTo(10));
      expect(m.exchanges).toHaveLength(oneByOne ? 10 : 2);
      return bytes;
    };
    const [single, plain, compressed] = [await bytesOf(() => ({}), true), await bytesOf(plainSeveral), await bytesOf(() => ({}))];
    expect(compressed).toBeLessThan(plain / 3);
    expect(compressed).toBeLessThanOrEqual(single);
  });

  it.each<[string, (answer: Uint8Array) => Uint8Array]>([
    ['is damaged', (answer) => { const other = answer.slice(); other[other.length - 12]! ^= 0xff; return other; }],
    ['holds more than a page may', () => frame(new TextEncoder().encode(`<urn:s> <urn:p> "${'x'.repeat(1_000)}" <urn:g> .\n`.repeat(4_300)))],
  ])('refuses a compressed answer that %s, and asks for each asset again', async (_what, changed) => {
    const m = await createMember({ assets: 10, answer: async (request, own) => {
      const answer = await own();
      return several(request) && request.phase === 'data' && isExactSyncGzipFrame(answer) ? changed(answer) : answer;
    } });
    await m.pass();
    expect(await m.held()).toEqual([0]);
    await m.pass();
    expect(await m.held()).toEqual(upTo(10));
    expect(m.asked().slice(2)).toEqual(upTo(10, 1).map((ordinal) => [ordinal]));
  });
});

describe('while all codecs of the member are busy', () => {
  const page = () => frame(new TextEncoder().encode('<urn:s> <urn:p> "o" <urn:g> .\n'.repeat(50)));

  it('waits for one with the page that is here, and goes on asking for several', async () => {
    let once = true;
    const m = await createMember({ assets: 20, answer: async (request, own) => {
      const answer = await own();
      if (several(request) && request.phase === 'data' && isExactSyncGzipFrame(answer) && once) { once = false; codecs.refusals = 3; }
      return answer;
    } });
    await m.pass();
    expect(once).toBe(false);
    expect(codecs.refusals).toBe(0);
    expect(await m.held()).toEqual(upTo(10));
    await m.passes(3);
    expect(await m.held()).toEqual(upTo(20));
    expect(m.asked().filter((ordinals) => ordinals.length === 1).length).toBeLessThanOrEqual(2);
  });

  it('refuses the page as before when none becomes free', async () => {
    codecs.refusals = 1_000;
    await expect(decodeNegotiatedExactSyncResponse(page(), { allowCompression: true })).rejects.toMatchObject({ code: 'BOUNDED_GZIP_CAPACITY' });
    expect(codecs.asked).toBe(10);
  });

  it('ends at once with the reason of a caller that gives up', async () => {
    const controller = new AbortController();
    const reason = new Error('given up');
    codecs.refusals = 1_000;
    codecs.onAsked = () => { setImmediate(() => controller.abort(reason)); };
    await expect(decodeNegotiatedExactSyncResponse(page(), { allowCompression: true, signal: controller.signal })).rejects.toBe(reason);
    expect(codecs.asked).toBe(1);
  });

  it('does not wait after any other error', async () => {
    const damaged = page(); damaged[30]! ^= 0xff;
    await expect(decodeNegotiatedExactSyncResponse(damaged, { allowCompression: true })).rejects.toThrow();
    expect(codecs.asked).toBe(1);
  });
});

describe('the request and the page', () => {
  it('names the encoding for several assets in a way that an older parser passes over', async () => {
    const request = { contextGraphId: 'cg', offset: 0, limit: 512, includeSharedMemory: false, targetPeerId: 'owner',
      requesterPeerId: 'member', phase: 'data' as const, assetUals: ['did:dkg:evm:1/0x1111111111111111111111111111111111111111/1',
        'did:dkg:evm:1/0x1111111111111111111111111111111111111111/2'], syncSessionId: 'session', needsAuth: true,
      computeSyncDigest: vi.fn(() => new Uint8Array(32)), getIdentityId: async () => 1n,
      signMessage: async () => ({ r: new Uint8Array(32), vs: new Uint8Array(32) }), gzipForSeveral: true };
    const signed = await buildSyncRequestEnvelope(request);
    expect(JSON.parse(new TextDecoder().decode(signed)).responseEncoding).toBe('gzip-nquads-v1');
    expect(JSON.stringify(request.computeSyncDigest.mock.calls)).not.toContain('gzip');
    const open = await buildSyncRequestEnvelope({ ...request, needsAuth: false });
    expect(new TextDecoder().decode(open)).toContain('|response-encoding|gzip-nquads-v1|');
    for (const wire of [signed, open]) {
      expect(responseEncodingNamedBy(wire)).toBe('gzip-nquads-v1');
      const old = parseOldSyncRequest(wire);
      expect(old.responseEncoding).toBeUndefined();
      expect(old).toMatchObject({ contextGraphId: 'cg', phase: 'data', assetUals: request.assetUals, syncSessionId: 'session' });
    }
    for (const needsAuth of [true, false]) {
      const undeclared = await buildSyncRequestEnvelope({ ...request, needsAuth, gzipForSeveral: undefined });
      expect(responseEncodingNamedBy(undeclared)).toBeUndefined();
    }
  });

  it.each(['cg|0|512|data|session|s|assets|x', 'cg|0|512|data|response-encoding|other|session|s', '{"contextGraphId":"cg"}',
    '{"responseEncoding":"other"}', '{"responseEncoding":"gzip-nquads-v1"'])('finds no encoding named by %s', (wire) => {
    expect(responseEncodingNamedBy(new TextEncoder().encode(wire))).toBeUndefined();
  });

  it('is read and cut as a plain page, whatever the request says of the encoding', () => {
    const profile = (responseEncoding?: string) => resolveSyncResponderRequestProfile({ legacyLimit: 500, includeSharedMemory: false,
      phase: 'data', pageMode: 'byte-budget-v1', pageRowsHint: 8_192, assetUals: PAGE.assetUals, responseEncoding });
    const [offered, plain] = [profile('gzip-nquads-v1'), profile()];
    expect({ ...offered.framing, serialize: 0 }).toEqual({ ...plain.framing, serialize: 0 });
    expect(offered.durableData).toEqual(plain.durableData);
    expect(offered.framing).toMatchObject({ limit: 512, maxPageBytes: 4 * 1024 * 1024 });
    expect(offered.pageCompression).toBeDefined();
    expect(plain.pageCompression).toBeUndefined();
  });

  it.each([{ includeSharedMemory: true }, { phase: 'snapshot' }, { assetUals: undefined }, { assetUals: [] }, { responseEncoding: 'other' }])(
    'offers nothing for %j', (change) => { expect(resolveExactSyncPageGzip({ ...PAGE, ...change })).toBeUndefined(); });

  it('sends a page plain that is larger than a page may be', async () => {
    const profile = resolveExactSyncPageGzip(PAGE);
    const small = new TextEncoder().encode('<urn:s> <urn:p> "long long long long" <urn:g> .\n'.repeat(100));
    expect(isExactSyncGzipFrame(await encodeResolvedExactSyncResponse(small, { profile }))).toBe(true);
    const large = new Uint8Array(4 * 1024 * 1024 + 1).fill(97);
    expect(await encodeResolvedExactSyncResponse(large, { profile })).toBe(large);
  });
});
