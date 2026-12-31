// SPDX-License-Identifier: Apache-2.0
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  noteRpcFailover,
  noteRpcExhaustion,
  noteRpcServed,
  classifyRpcFailoverError,
  hostOnlyRpcText,
  shortRpcText,
  rpcHost,
  getRpcFailoverStats,
  _resetRpcFailoverStatsForTest,
  _setRpcFailoverClockForTest,
} from '../src/rpc-failover-log.js';
import { isKnownTransactionError } from '../src/evm-adapter-rpc.js';
import { rpcRefusal } from './helpers/rpc-refusal.js';

describe('rpc-failover-log', () => {
  let warnSpy: ReturnType<typeof vi.spyOn>;
  let clock = 0;

  beforeEach(() => {
    _resetRpcFailoverStatsForTest();
    clock = 1_000_000;
    _setRpcFailoverClockForTest(() => clock);
    warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    warnSpy.mockRestore();
    _resetRpcFailoverStatsForTest();
  });

  describe('classifyRpcFailoverError', () => {
    it('reduces errors to the bounded enum', () => {
      expect(classifyRpcFailoverError({ code: 'RPC_ENDPOINTS_EXHAUSTED' })).toBe('EXHAUSTED');
      expect(classifyRpcFailoverError({ message: 'no runners?!' })).toBe('EXHAUSTED');
      expect(classifyRpcFailoverError({ status: 429 })).toBe('THROTTLE_429');
      expect(classifyRpcFailoverError({ message: 'Too Many Requests' })).toBe('THROTTLE_429');
      expect(classifyRpcFailoverError({ status: 503 })).toBe('SERVER_5XX');
      expect(classifyRpcFailoverError({ code: 'TIMEOUT' })).toBe('TIMEOUT');
      expect(classifyRpcFailoverError({ code: 'ECONNREFUSED' })).toBe('NETWORK');
      expect(classifyRpcFailoverError({ message: 'something nobody classifies' })).toBe('OTHER');
    });

    it('never throws on non-object / undefined inputs (classifies as OTHER)', () => {
      expect(() => classifyRpcFailoverError(undefined)).not.toThrow();
      expect(classifyRpcFailoverError(undefined)).toBe('OTHER');
      expect(classifyRpcFailoverError(null)).toBe('OTHER');
      expect(classifyRpcFailoverError('econnrefused string')).toBe('NETWORK');
      expect(classifyRpcFailoverError(123)).toBe('OTHER');
    });
  });

  describe('rpcHost', () => {
    it('reduces a URL to host-only and never throws on garbage', () => {
      expect(rpcHost('https://base-rpc.publicnode.com/v1/key')).toBe('base-rpc.publicnode.com');
      expect(rpcHost('not a url')).toBe('unparseable-rpc');
    });
  });

  describe('the refusal of a signed transaction', () => {
    const signedTx = `0x02${'ab'.repeat(300)}`;
    const HASH = `0x${'cd'.repeat(32)}`;

    it.each([
      ['AlreadyKnown', true, 'AlreadyKnown'],
      ['already known', true, 'already known'],
      ['ReplacementNotAllowed', false, 'ReplacementNotAllowed'],
      ['replacement transaction underpriced', false, 'replacement fee too low'],
      ['nonce too low', false, 'nonce has already been used'],
    ])('"%s" is recognised as known or not, and is told without the transaction', (answer, known, told) => {
      const error = rpcRefusal(answer, signedTx);
      expect(error.message).toContain(signedTx);
      expect(isKnownTransactionError(error)).toBe(known);

      const short = shortRpcText(`tx ${HASH} at https://rpc.example.org/KEY: ${error.message}`);
      expect(short).toContain(told);
      expect(short).toContain(answer);
      expect(short).toContain(`tx ${HASH} at rpc.example.org`);
      expect(short).not.toMatch(/payload|transaction="|abab|KEY/);
      expect(short.length).toBeLessThan(300);
    });

    it('cuts other long hex, also twice', () => {
      const text = `reverted (data="0x${'ef'.repeat(200)}", hash ${HASH})`;
      expect(shortRpcText(text)).toBe(`reverted (data="0x…", hash ${HASH})`);
      expect(shortRpcText(shortRpcText(text))).toBe(shortRpcText(text));
    });
  });

  describe('hostOnlyRpcText', () => {
    it('reduces every URL in provider text to its host, however the text quotes it', () => {
      // ethers' message for an HTTP-level error quotes the request URL in JSON.
      expect(hostOnlyRpcText(
        'server response 401 Unauthorized (info={ "requestUrl": '
          + '"https://rpc.example.invalid/v2/FAKEKEY123?apikey=FAKEKEY123", "responseStatus": "401 Unauthorized" })',
      )).toBe(
        'server response 401 Unauthorized (info={ "requestUrl": "rpc.example.invalid", '
          + '"responseStatus": "401 Unauthorized" })',
      );
      // HTML attributes and angle brackets end a URL too; any scheme, any case,
      // and userinfo never survives.
      expect(hostOnlyRpcText(
        '<a href="HTTPS://user:FAKEKEY123@rpc.example.invalid:8545/v2/FAKEKEY123">sign up</a>',
      )).toBe('<a href="rpc.example.invalid:8545">sign up</a>');
      expect(hostOnlyRpcText("see <wss://rpc.example.invalid/ws/FAKEKEY123> or 'https://docs.example.invalid/limits'"))
        .toBe("see <rpc.example.invalid> or 'docs.example.invalid'");
      // Nothing of a URL that cannot be parsed survives either.
      expect(hostOnlyRpcText('https://[FAKEKEY123')).toBe('unparseable-rpc');
    });

    it('returns text without a URL unchanged', () => {
      expect(hostOnlyRpcText('connect ECONNREFUSED 127.0.0.1:8545')).toBe('connect ECONNREFUSED 127.0.0.1:8545');
    });

    // GH#2945: prose punctuation after a URL is not part of it - it used to be consumed with the URL,
    // which glued words together and, for "host:port:", dropped the host entirely.
    it.each([
      ['(https://h.example/KEY)', '(h.example)'],
      ['https://a.example/K1, https://b.example/K2: boom', 'a.example, b.example: boom'],
      ['https://h.example:8545: boom', 'h.example:8545: boom'],
      ['see https://h.example/KEY.', 'see h.example.'],
      ['wait! https://h.example/KEY?', 'wait! h.example?'],
      ['a https://h.example/KEY; b', 'a h.example; b'],
      ['http://[::1]:8545/KEY failed', '[::1]:8545 failed'],
    ])('keeps the punctuation after a URL and still reduces it: %s', (input, expected) => {
      expect(hostOnlyRpcText(input)).toBe(expected);
    });

    it('leaves a bare scheme alone and is idempotent on its own output', () => {
      expect(hostOnlyRpcText('proxy via https:// only')).toBe('proxy via https:// only');
      const once = hostOnlyRpcText('failed (https://h.example/KEY), retry https://h.example:8545/K2: boom');
      expect(hostOnlyRpcText(once)).toBe(once);
      expect(once).not.toMatch(/KEY|K2/);
    });

    it('is total: a non-string input is coerced instead of throwing on a failure path', () => {
      expect(hostOnlyRpcText(undefined as unknown as string)).toBe('');
      expect(hostOnlyRpcText(null as unknown as string)).toBe('');
      expect(hostOnlyRpcText(42 as unknown as string)).toBe('42');
    });

    it('does not scan a URL-free message: a long hex run costs microseconds, not seconds', () => {
      const calldata = `0x${'ab12'.repeat(40_000)}`;
      const started = performance.now();
      expect(hostOnlyRpcText(calldata)).toBe(calldata);
      expect(performance.now() - started).toBeLessThan(50);
    });

    it('scans linearly when long calldata sits before, after or right against a URL (an ethers error quotes both)', () => {
      const calldata = `0x${'ab12'.repeat(20_000)}`;
      const cases = [
        { text: `RPC failed at https://rpc.example/v2/KEY with payload ${calldata}`, expected: `RPC failed at rpc.example with payload ${calldata}` },
        { text: `payload ${calldata} failed at https://rpc.example/v2/KEY`, expected: `payload ${calldata} failed at rpc.example` },
      ];
      for (const { text, expected } of cases) {
        const started = performance.now();
        const reduced = hostOnlyRpcText(text);
        // The quadratic scan took ~6 s on this input; a linear one takes milliseconds.
        expect(performance.now() - started).toBeLessThan(500);
        expect(reduced).toBe(expected);
      }
      // A run glued to the scheme loses at most the scheme's 32 characters of it; the key never survives.
      const started = performance.now();
      const glued = hostOnlyRpcText(`${calldata}https://rpc.example/v2/KEY`);
      expect(performance.now() - started).toBeLessThan(500);
      expect(glued.endsWith('rpc.example')).toBe(true);
      expect(glued).not.toContain('KEY');
      expect(glued.length).toBeGreaterThan(calldata.length - 40);
    });
  });

  describe('noteRpcFailover: dedup gate + counters', () => {
    it('emits at most one line per host|class per window; counter counts every call', () => {
      const err = { code: 'SERVER_ERROR', status: 503 };
      noteRpcFailover('publish broadcast', 'https://a.example', err, 'https://b.example');
      expect(warnSpy).toHaveBeenCalledTimes(1);

      // Second identical failover inside the window is SUPPRESSED (dedup gate).
      noteRpcFailover('publish broadcast', 'https://a.example', err, 'https://b.example');
      expect(warnSpy).toHaveBeenCalledTimes(1);

      // ...but the counter records BOTH (coarse health signal).
      const snap = getRpcFailoverStats();
      expect(snap.failovers).toBe(2);
      expect(snap.byErrorClass.SERVER_5XX).toBe(2);
      expect(snap.byEndpointHost['a.example']).toBe(2);

      // Advancing past the window re-emits, with a suppressed-count rollup.
      clock += 6 * 60_000;
      noteRpcFailover('publish broadcast', 'https://a.example', err, 'https://b.example');
      expect(warnSpy).toHaveBeenCalledTimes(2);
      expect(String(warnSpy.mock.calls[1][0])).toMatch(/suppressed/);
    });

    it('logs host-only — never a full URL (no key leak)', () => {
      noteRpcFailover('x', 'https://secret.example/abc123key', { status: 500 }, 'https://b.example');
      const line = String(warnSpy.mock.calls[0][0]);
      expect(line).not.toContain('://');
      expect(line).not.toContain('abc123key');
      expect(line).toContain('secret.example');
    });

    it('never throws even if console.warn throws — failover must not abort', () => {
      warnSpy.mockImplementation(() => {
        throw new Error('logger boom');
      });
      expect(() => noteRpcFailover('x', 'https://a.example', { status: 500 })).not.toThrow();
      // The counter still advanced despite the throwing sink.
      expect(getRpcFailoverStats().failovers).toBe(1);
    });
  });

  describe('noteRpcExhaustion', () => {
    it('counts and logs host-only', () => {
      noteRpcExhaustion('publish broadcast', ['https://a.example/k', 'https://b.example']);
      expect(getRpcFailoverStats().exhaustions).toBe(1);
      const line = String(warnSpy.mock.calls[0][0]);
      expect(line).not.toContain('://');
      expect(line).toContain('a.example');
    });
  });

  describe('getRpcFailoverStats', () => {
    it('returns a plain, host-only JSON snapshot', () => {
      noteRpcFailover('x', 'https://a.example', { status: 429 }, 'https://b.example');
      expect(getRpcFailoverStats()).toEqual({
        failovers: 1,
        exhaustions: 0,
        preferredEstablishments: 0,
        byErrorClass: { THROTTLE_429: 1 },
        byEndpointHost: { 'a.example': 1 },
        servedByEndpointHost: {},
      });
    });
  });

  describe('noteRpcServed', () => {
    let logSpy: ReturnType<typeof vi.spyOn>;
    beforeEach(() => { logSpy = vi.spyOn(console, 'log').mockImplementation(() => {}); });
    afterEach(() => { logSpy.mockRestore(); });

    it('counts every successful call per host, host-only (no key leak)', () => {
      noteRpcServed('read cgKaCount', 'https://a.example/secretkey', { mode: 'read', key: 'read-cg-count' });
      noteRpcServed('read cgKaCount', 'https://a.example/secretkey', { mode: 'read', key: 'read-cg-count' });
      const snap = getRpcFailoverStats();
      expect(snap.servedByEndpointHost).toEqual({ 'a.example': 2 });
      // never the full URL / key
      const logged = logSpy.mock.calls.map((c) => String(c[0])).join('\n');
      expect(logged).not.toContain('secretkey');
    });

    it('reads log only on a provider CHANGE, not per call', () => {
      noteRpcServed('read x', 'https://a.example', { mode: 'read', key: 'read-x' });   // first sighting -> logs
      noteRpcServed('read x', 'https://a.example', { mode: 'read', key: 'read-x' });   // same host    -> silent
      noteRpcServed('read x', 'https://a.example', { mode: 'read', key: 'read-x' });   // same host    -> silent
      expect(logSpy).toHaveBeenCalledTimes(1);
      expect(String(logSpy.mock.calls[0][0])).toContain('via a.example');
      noteRpcServed('read x', 'https://b.example', { mode: 'read', key: 'read-x' });   // shift        -> logs
      expect(logSpy).toHaveBeenCalledTimes(2);
      expect(String(logSpy.mock.calls[1][0])).toContain('via b.example (provider shift)');
      // ...but every call was still counted
      expect(getRpcFailoverStats().servedByEndpointHost).toEqual({ 'a.example': 3, 'b.example': 1 });
    });

    it('uses a stable key for read suppression, independent from display-label wording', () => {
      noteRpcServed('read cgKaCount', 'https://a.example', { mode: 'read', key: 'evm:31337|read|cg-count' });
      noteRpcServed('read cgKaCount renamed', 'https://a.example', { mode: 'read', key: 'evm:31337|read|cg-count' });

      expect(logSpy).toHaveBeenCalledTimes(1);
      expect(getRpcFailoverStats().servedByEndpointHost).toEqual({ 'a.example': 2 });
    });

    it('keeps overflow read labels bounded without logging every repeated same-host success', () => {
      for (let i = 0; i < 64; i += 1) {
        noteRpcServed(`read ${i}`, 'https://seed.example', { mode: 'read', key: `read-${i}` });
      }
      logSpy.mockClear();

      noteRpcServed('read overflow', 'https://overflow.example', { mode: 'read', key: 'read-overflow' });
      noteRpcServed('read overflow', 'https://overflow.example', { mode: 'read', key: 'read-overflow' });

      expect(logSpy).toHaveBeenCalledTimes(1);
      expect(getRpcFailoverStats().servedByEndpointHost['overflow.example']).toBe(2);
    });

    it('tx broadcasts (alwaysLog) log every success for per-tx attribution', () => {
      noteRpcServed('V10 publish broadcast', 'https://a.example', { mode: 'write' });
      noteRpcServed('V10 publish broadcast', 'https://a.example', { mode: 'write' }); // same host, still logs
      expect(logSpy).toHaveBeenCalledTimes(2);
      expect(String(logSpy.mock.calls[0][0])).toBe('[chain] RPC served: V10 publish broadcast via a.example');
    });

    it('never throws even if console.log throws — the call path must not abort', () => {
      logSpy.mockImplementation(() => { throw new Error('sink down'); });
      expect(() => noteRpcServed('read x', 'https://a.example', { mode: 'write' })).not.toThrow();
      expect(getRpcFailoverStats().servedByEndpointHost['a.example']).toBe(1);
    });
  });
});
