// record.cjs: notes the SPARQL texts that tests send to the in-process Oxigraph store, up to two for every form (shape.cjs), one file per process.
// NODE_OPTIONS="--require <this file>" RECORD_QUERIES_FROM=<checkout> RECORD_QUERIES_OUT=<folder> npx vitest run …
const { createRequire } = require('node:module');
const fs = require('node:fs'), path = require('node:path');
const { threadId } = require('node:worker_threads');
const from = process.env.RECORD_QUERIES_FROM, out = process.env.RECORD_QUERIES_OUT;
if (from && out) {
  const file = path.join(out, `q-${process.pid}-${threadId}.jsonl`), note = (line) => fs.appendFileSync(file, `${JSON.stringify(line)}\n`);
  try {
    fs.mkdirSync(out, { recursive: true });
    const { shapeOf, hash } = require('./shape.cjs');
    const { Store } = createRequire(path.join(from, 'packages/storage/package.json'))('oxigraph');
    // Vitest gives every test file a process of its own: merge.mjs compares their number with the number of files.
    if (/[\\/]vitest[\\/]dist[\\/]workers[\\/]/.test(process.argv[1] ?? '') && threadId === 0) note({ kind: 'worker' });
    const seen = new Map(), root = `${path.resolve(from)}${path.sep}`;
    /** Who asks: the first places outside the store's adapters. */
    const places = () => {
      const limit = Error.stackTraceLimit; Error.stackTraceLimit = 60; const { stack } = new Error(); Error.stackTraceLimit = limit;
      return stack.split('\n').flatMap((line) => { const m = /(packages\/[^/]+\/(?:src|test|dist|test-live)\/[^:)]+):(\d+)/.exec(line); return m && !m[1].includes('storage/src/adapters/') && !m[1].includes('storage/dist/adapters/') && !line.includes('node_modules') ? [`${m[1]}:${m[2]}`] : []; }).slice(0, 3);
    };
    const record = (kind, text, error) => {
      try {
        let shapes; try { shapes = shapeOf(kind, text); } catch { shapes = { shape: hash(`${kind} ${text}`), wide: hash(`${kind} ${text}`) }; }
        const key = `${error ? 'no' : 'ok'} ${shapes.shape}`, before = seen.get(key) ?? [], own = hash(text);
        if (before.length >= 2 || before.includes(own)) return;
        seen.set(key, [...before, own]);
        const test = globalThis.__vitest_worker__?.filepath, common = { kind, ...shapes, length: text.length, at: places(), ...(test ? { test: String(test).replace(root, '') } : {}), ...(error ? { refused: String(error.message ?? error).slice(0, 200) } : {}) };
        note(text.length <= 4_000_000 ? { ...common, text } : { ...common, tooLong: true });
      } catch { /* a note is never worth a failed test */ }
    };
    for (const kind of ['query', 'update']) {
      const own = Store.prototype[kind];
      Store.prototype[kind] = function (text, ...rest) {
        let result; try { result = own.call(this, text, ...rest); } catch (error) { record(kind, String(text), error ?? 'error'); throw error; }
        record(kind, String(text)); return result;
      };
    }
  } catch (error) { try { fs.appendFileSync(path.join(out, 'failed.txt'), `${process.pid} ${error.message}\n`); } catch { /* nothing to write to */ } }
}
