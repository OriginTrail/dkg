// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { replaceWebAddresses, sanitizeRpcMessage } from '../src/web-addresses-in-text.js';

describe('sanitizeRpcMessage', () => {
  it.each([
    // A login, a path and a query string may hold commas, closing brackets and quotes.
    ['https://user:se,cret@rpc.example/v2', '[rpc]'],
    ['https://user:se)cret@rpc.example/v2', '[rpc]'],
    ["https://user:se'cret@rpc.example/v2", '[rpc]'],
    ['https://user:se"cret@rpc.example/v2', '[rpc]'],
    ['https://rpc.example/v2/ab,cd', '[rpc]'],
    ["https://rpc.example/?key=ab)cd'ef", '[rpc]'],
    ['HTTPS://RPC.example/v2/ab', '[rpc]'],
    ['http://[::1]', '[rpc]'],
    ['(http://[::1]:8545/k)', '([rpc])'],
    // Several addresses in one text.
    ['https://a.example/k1, https://b.example/k2', '[rpc], [rpc]'],
    ['https://a.example/k1,https://b.example/k2', '[rpc],[rpc]'],
    ['https://a.example/k1;https://b.example/k2', '[rpc];[rpc]'],
    ['https://a.example,https://user:p,w@b.example, https://c.example', '[rpc],[rpc], [rpc]'],
    ['["https://a.example/k1","https://b.example/k2"]', '["[rpc]","[rpc]"]'],
    ['https://proxy.example/?to=https://rpc.example/k failed', '[rpc] failed'],
    // An address later in the same run of text, after one that a quote closed.
    [
      'failed {"a":"https://rpc.example/?key=k1","b":"see=http://rpc.example/v2/k2"} after 3 tries',
      'failed {"a":"[rpc]","b":"see=[rpc]"} after 3 tries',
    ],
    [
      'failed {"a":"https://rpc.example/?key=k1","b":"GET:http://user:k3@rpc.example:8545","c":1} after 3 tries',
      'failed {"a":"[rpc]","b":"GET:[rpc]} after 3 tries',
    ],
    // The text around an address stays.
    ['failed (https://a.example/k) after 3 tries', 'failed ([rpc]) after 3 tries'],
    ['failed (https://a.example/k). Try again', 'failed ([rpc] Try again'],
    ['failed at "https://a.example/k". Try again', 'failed at "[rpc]". Try again'],
    ["failed at 'https://a.example/k'; next", "failed at '[rpc]'; next"],
    ['"https://a.example/k"', '"[rpc]"'],
    ["'https://a.example/k'", "'[rpc]'"],
    ['"https://user:se",cret@rpc.example/v2"', '"[rpc]"'],
    // No address, so nothing changes.
    ['', ''],
    ['execution reverted: not enough TRAC (code=CALL_EXCEPTION)', 'execution reverted: not enough TRAC (code=CALL_EXCEPTION)'],
    ['the URL must start with "http://" or "https://"', 'the URL must start with "http://" or "https://"'],
    ['{"prefix":"https://","code":1}', '{"prefix":"https://","code":1}'],
    ['https://', 'https://'],
    ['the URL must start with http:// or https://.', 'the URL must start with http:// or https://.'],
  ])('%s -> %s', (text, expected) => {
    expect(sanitizeRpcMessage(text)).toBe(expected);
  });

  it.each([
    ['{"requestUrl":"https://a.example/k","code":-32005}', '{"requestUrl":"[rpc]","code":-32005}'],
    ['{"error":{"url":"https://a.example/k"},"code":429}', '{"error":{"url":"[rpc]"},"code":429}'],
    ['[{"url":"https://a.example/k"},{"code":429}]', '[{"url":"[rpc]"},{"code":429}]'],
    ['{"code":429,"url":"https://a.example/k"}', '{"code":429,"url":"[rpc]"}'],
    [String.raw`{\"requestUrl\":\"https://a.example/k\",\"code\":429}`, String.raw`{\"requestUrl\":\"[rpc]\",\"code\":429}`],
    // Marks before the closing quote are part of the address.
    ['{"requestUrl":"https://rpc.example/?apiKey=!!::!!","code":429}', '{"requestUrl":"[rpc]","code":429}'],
    [String.raw`{\"requestUrl\":\"https://rpc.example/?apiKey=!!::!!\",\"code\":429}`, String.raw`{\"requestUrl\":\"[rpc]\",\"code\":429}`],
    // An @ in a later member doesn't belong to the address.
    [
      '{"requestUrl":"https://rpc.example","code":429,"responseBody":"account@example.com"}',
      '{"requestUrl":"[rpc]","code":429,"responseBody":"account@example.com"}',
    ],
    [
      'info={ "requestUrl": "https://a.example/k", "responseStatus": "429 Too Many Requests" }, code=SERVER_ERROR',
      'info={ "requestUrl": "[rpc]", "responseStatus": "429 Too Many Requests" }, code=SERVER_ERROR',
    ],
  ])('keeps JSON around an address readable: %s', (text, expected) => {
    expect(sanitizeRpcMessage(text)).toBe(expected);
  });

  // Sentence marks at the end may belong to the address, so they are replaced with it.
  it.each([
    ['failed at https://a.example/k. Try again', 'failed at [rpc] Try again'],
    ['failed at https://a.example:8545: timeout', 'failed at [rpc] timeout'],
    ['failed at https://rpc.example/?apiKey=!!::!! after 3 tries', 'failed at [rpc] after 3 tries'],
    ['failed at https://rpc.example/?apiKey=ab)!! after 3 tries', 'failed at [rpc] after 3 tries'],
    ['failed at https://rpc.example/?apiKey=ab!!), next', 'failed at [rpc]), next'],
    ['https://a.example/?k=!!;https://b.example/?k=!!', '[rpc];[rpc]'],
  ])('replaces sentence marks at the end of an address: %s', (text, expected) => {
    expect(sanitizeRpcMessage(text)).toBe(expected);
  });

  it.each([
    ['{"code":429,"requestUrl":"https://rpc.example/?apiKey=!!::!!"}', '{"code":429,"requestUrl":"[rpc]"}'],
    [String.raw`{\"code\":429,\"requestUrl\":\"https://rpc.example/?apiKey=!!::!!\"}`, String.raw`{\"code\":429,\"requestUrl\":\"[rpc]\"}`],
    [String.raw`{"error":"{\"requestUrl\":\"https://rpc.example/?k=!!\"}"}`, String.raw`{"error":"{\"requestUrl\":\"[rpc]\"}"}`],
    ['info={ "requestUrl": "https://rpc.example/?k=!!", "responseStatus": "429" }', 'info={ "requestUrl": "[rpc]", "responseStatus": "429" }'],
    ['"https://rpc.example/?k=ab)" after', '"[rpc]" after'],
    ["'https://rpc.example/?k=ab)' after", "'[rpc]' after"],
    ['"https://rpc.example/?k=ab"!!, next', '"[rpc]"!!, next'],
    ['"https://rpc.example/?k=ab"!!", next', '"[rpc]", next'],
    // A key that ends in a backslash, which JSON writes twice.
    [String.raw`{"requestUrl":"https://rpc.example/?k=ab\\"}`, '{"requestUrl":"[rpc]"}'],
    ['["https://a.example/?k=!!","https://b.example/?k=!!"]', '["[rpc]","[rpc]"]'],
  ])('ends a quoted address exactly at its closing quote: %s', (text, expected) => {
    expect(sanitizeRpcMessage(text)).toBe(expected);
  });

  // The quote that opened before the address may also be part of its path, query or login.
  it.each([
    ["failed at 'https://rpc.example/v2/ab',SECRET' after 3 tries", "failed at '[rpc]' after 3 tries"],
    ["failed at 'https://rpc.example/v2/ab')SECRET' after 3 tries", "failed at '[rpc]' after 3 tries"],
    ["failed at 'https://rpc.example/?key=ab',SECRET' after 3 tries", "failed at '[rpc]' after 3 tries"],
    ["failed at 'https://rpc.example/?key=ab']SECRET' after 3 tries", "failed at '[rpc]' after 3 tries"],
    ['failed at "https://rpc.example/v2/ab",SECRET" after 3 tries', 'failed at "[rpc]" after 3 tries'],
    ['failed at "https://rpc.example/v2/ab")SECRET" after 3 tries', 'failed at "[rpc]" after 3 tries'],
    ['failed at "https://rpc.example/?key=ab"}SECRET" after 3 tries', 'failed at "[rpc]" after 3 tries'],
    ['failed at "https://rpc.example/?key=ab","SECRET" after 3 tries', 'failed at "[rpc]" after 3 tries'],
    ['failed at "https://user:ab","SECRET@rpc.example/v2" after 3 tries', 'failed at "[rpc]" after 3 tries'],
    // Escaped and plain quotes don't close each other.
    [String.raw`{"url":"https://rpc.example/v2/ab\",\"SECRET\":1","code":429}`, '{"url":"[rpc]","code":429}'],
  ])('hides more where a quote inside an address looks like its end: %s', (text, expected) => {
    expect(sanitizeRpcMessage(text)).toBe(expected);
  });

  it.each([[undefined, ''], [null, ''], [42, '42']])('takes %s without throwing', (value, expected) => {
    expect(sanitizeRpcMessage(value as unknown as string)).toBe(expected);
  });

  it.each([
    ['one long value', () => `{"requestUrl":"https://a.example/k","responseBody":"${'x'.repeat(16_000_000)}"} after 3 tries`, '{"requestUrl":"[rpc]","responseBody":"', 16_000_054],
    ['one long address', () => `https://a.example/${'x'.repeat(16_000_000)} after 3 tries`, '[rpc] after', 19],
  ])('reads 16 million characters in well under a second: %s', (_name, build, startsWith, length) => {
    const text = build();
    const startedAt = performance.now();
    const result = sanitizeRpcMessage(text);
    expect(performance.now() - startedAt).toBeLessThan(1_000);
    expect(result.startsWith(startsWith)).toBe(true);
    expect(result.endsWith(' after 3 tries')).toBe(true);
    expect(result.length).toBe(length);
  });

  // Texts on which a scan that goes back over what it has read would take far longer.
  it.each([
    ['marks inside an address', `"https://${'a,)\'"'.repeat(200_000)}${','.repeat(200_000)}z`, '"[rpc]'],
    ['marks after an address', `"https://a.example/k${'"'.repeat(1_000_000)}`, '"[rpc]"'],
    ['brackets after an address', `https://a.example/k${')'.repeat(1_000_000)}`, `[rpc]${')'.repeat(1_000_000)}`],
    ['backslashes', `${'\\'.repeat(500_000)}"https://a.example/${'\\"'.repeat(500_000)}z`, `${'\\'.repeat(500_000)}"[rpc]`],
    ['many addresses', '"https://a.example/k","b":'.repeat(50_000), '"[rpc]","b":'.repeat(50_000)],
    ['many schemes', `"${'https://'.repeat(200_000)}`, '"[rpc]'],
  ])('stays fast on a long text: %s', (_name, text, expected) => {
    const startedAt = performance.now();
    const result = sanitizeRpcMessage(`${text} after 3 tries`);
    expect(performance.now() - startedAt).toBeLessThan(1_000);
    expect(result === `${expected} after 3 tries`).toBe(true);
  });
});

describe('replaceWebAddresses', () => {
  it('passes each whole address to the caller and puts the answer in its place', () => {
    const seen: string[] = [];
    const result = replaceWebAddresses(
      'tried "https://user:p,w@a.example/k1", (http://b.example:8545/k2) and gave up',
      (address) => `<${seen.push(address)}>`,
    );
    expect(seen).toEqual(['https://user:p,w@a.example/k1', 'http://b.example:8545/k2']);
    expect(result).toBe('tried "<1>", (<2>) and gave up');
  });

  it('lets the caller replace addresses while it answers', () => {
    const result = replaceWebAddresses('https://a.example/k1 https://b.example/k2', () => sanitizeRpcMessage('via https://c.example/k3'));
    expect(result).toBe('via [rpc] via [rpc]');
  });
});
