import { describe, expect, it } from 'vitest';
import { decodeSparqlJsonQueryResult, SparqlJsonResultsShapeError } from '../src/sparql-json-query-result.js';
import { streamSparqlJsonSelectRows } from '../src/sparql-json-select-stream.js';

function chunkedResponse(chunks: readonly Uint8Array[]): Response {
  return new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  }), { status: 200 });
}

/** Every row the stream hands out, and the size of each batch. */
async function streamed(body: string | Uint8Array, batchSize: number, cut: (bytes: Uint8Array) => Uint8Array[] = (bytes) => [bytes]) {
  const bytes = typeof body === 'string' ? new TextEncoder().encode(body) : body;
  const rows: Array<Record<string, string>> = [];
  const batches: number[] = [];
  const count = await streamSparqlJsonSelectRows(chunkedResponse(cut(bytes)), batchSize, async (batch) => {
    batches.push(batch.length);
    rows.push(...batch);
  });
  return { rows, batches, count };
}

const term = (type: string, value: string, extra: Record<string, string> = {}) => ({ type, value, ...extra });
const BODY = JSON.stringify({
  head: { vars: ['s', 'p', 'o'], link: ['urn:link'] },
  results: {
    distinct: false,
    bindings: [
      { s: term('uri', 'urn:s'), p: term('uri', 'urn:p'), o: term('literal', 'plain') },
      { s: term('uri', 'urn:s'), p: term('uri', 'urn:p'), o: term('literal', '<urn:looks-like-an-iri>') },
      { s: term('bnode', 'b0'), p: term('uri', 'urn:p'), o: term('literal', 'braces } ] { [ "quoted" \\ back', { 'xml:lang': 'en' }) },
      { s: term('uri', 'urn:s'), p: term('uri', 'urn:p'), o: term('typed-literal', '7', { datatype: 'http://www.w3.org/2001/XMLSchema#integer' }) },
      { s: term('uri', 'urn:s'), p: term('uri', 'urn:p'), o: term('literal', 'smile \u{1F600} tab \t line \n') },
      { s: term('uri', 'urn:s'), p: term('uri', 'urn:p') },
    ],
  },
}, null, 2);

describe('SPARQL JSON SELECT streaming', () => {
  it('hands out every row as the buffered decode reads it, in batches, at every transport boundary', async () => {
    const expected = (decodeSparqlJsonQueryResult(BODY, 'select') as { bindings: Array<Record<string, string>> }).bindings;
    expect(expected).toHaveLength(6);
    expect(expected[1]!['o']).toBe('"<urn:looks-like-an-iri>"');
    const whole = await streamed(BODY, 4);
    expect(whole).toEqual({ rows: expected, batches: [4, 2], count: 6 });
    const bytes = new TextEncoder().encode(BODY);
    for (let at = 1; at < bytes.length; at += 1) {
      const split = await streamed(bytes, 2, (all) => [all.subarray(0, at), all.subarray(at)]);
      expect(split.rows, `split at ${at}`).toEqual(expected);
    }
    const byByte = await streamed(bytes, 1, (all) => Array.from(all, (byte) => Uint8Array.of(byte)));
    expect(byByte).toEqual({ rows: expected, batches: [1, 1, 1, 1, 1, 1], count: 6 });
  });

  it('hands out no rows of an empty answer', async () => {
    expect(await streamed('{"head":{"vars":["s"]},"results":{"bindings":[]}}', 3)).toEqual({ rows: [], batches: [], count: 0 });
  });

  it('reads the body no further while a batch is taken', async () => {
    const rows = Array.from({ length: 50 }, (_, i) => `{"s":{"type":"uri","value":"urn:s${i}"}}`);
    const chunks = ['{"head":{"vars":["s"]},"results":{"bindings":[', ...rows.map((row, i) => (i > 0 ? ',' : '') + row), ']}}'];
    let pulled = 0;
    const response = new Response(new ReadableStream<Uint8Array>({
      pull(controller) {
        const chunk = chunks[pulled];
        pulled += 1;
        if (chunk === undefined) controller.close();
        else controller.enqueue(new TextEncoder().encode(chunk));
      },
    }, { highWaterMark: 0 }), { status: 200 });
    const seen: number[] = [];
    let release: (() => void) | undefined;
    const reading = streamSparqlJsonSelectRows(response, 10, async (batch) => {
      seen.push(pulled);
      if (seen.length === 1) await new Promise<void>((resolve) => { release = resolve; });
      expect(batch).toHaveLength(10);
    });
    await expect.poll(() => release !== undefined).toBe(true);
    const held = pulled;
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(pulled).toBe(held);
    release!();
    expect(await reading).toBe(50);
    expect(seen[0]).toBeLessThan(chunks.length);
  });

  it.each([
    ['an answer cut short', '{"head":{"vars":["s"]},"results":{"bindings":[{"s":{"type":"uri","value":"urn:s"}}'],
    ['an answer cut inside a string', '{"head":{"vars":["s"]},"results":{"bindings":[{"s":{"type":"uri","value":"urn'],
    ['more after the answer', '{"head":{"vars":["s"]},"results":{"bindings":[]}} {"error":"later"}'],
    ['bindings before the head', '{"results":{"bindings":[{"s":{"type":"uri","value":"urn:s"}}]},"head":{"vars":["s"]}}'],
    ['something other than an object among the bindings', '{"head":{"vars":["s"]},"results":{"bindings":[{"s":{"type":"uri","value":"urn:s"}},"x"]}}'],
    ['no bindings', '{"head":{"vars":["s"]},"results":{}}'],
    ['no head', '{"results":{"bindings":[]}}'],
    ['an answer that is not an object', '[{"head":{"vars":["s"]}}]'],
    ['a scalar answer', '42'],
    ['an answer that closes before it opens', '}{"head":{"vars":["s"]},"results":{"bindings":[]}}'],
    ['bindings twice', '{"head":{"vars":["s"]},"results":{"bindings":[],"bindings":[]}}'],
    ['a value without a key', '{"head":{"vars":["s"]},:"results"}'],
    ['a binding of an undeclared variable', '{"head":{"vars":["s"]},"results":{"bindings":[{"x":{"type":"uri","value":"urn:s"}}]}}'],
    ['a term of no known kind', '{"head":{"vars":["s"]},"results":{"bindings":[{"s":{"type":"other","value":"urn:s"}}]}}'],
    ['a binding that is not JSON', '{"head":{"vars":["s"]},"results":{"bindings":[{"s":{"type":"uri","value":"urn:s"},}]}}'],
  ])('refuses %s', async (_, body) => {
    await expect(streamed(body, 1)).rejects.toBeInstanceOf(SparqlJsonResultsShapeError);
  });

  it('refuses a body that is not UTF-8', async () => {
    const bytes = new TextEncoder().encode('{"head":{"vars":["s"]},"results":{"bindings":[{"s":{"type":"literal","value":"x"}}]}}');
    bytes[bytes.indexOf(0x78)] = 0xff;
    await expect(streamed(bytes, 1)).rejects.toBeInstanceOf(SparqlJsonResultsShapeError);
  });

  it('refuses a batch size that is not a positive integer', async () => {
    await expect(streamed('{"head":{"vars":[]},"results":{"bindings":[]}}', 0)).rejects.toBeInstanceOf(RangeError);
  });
});
