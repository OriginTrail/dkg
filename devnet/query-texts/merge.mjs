// merge.mjs RAW OUT CHECKOUT NAME: all notes of one machine as one file, OUT/texts.jsonl, with up to three texts for every form (the first, the shortest, the longest),
// and OUT/notes.json: for every lane how much was noted and which tests failed. Exit 1 when the machine or one of its lanes noted nothing at all.
import { createReadStream, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
const [raw, out, checkout, name] = process.argv.slice(2); mkdirSync(out, { recursive: true });
const kept = new Map(), lanes = {}; let tooLong = 0;
for (const lane of existsSync(raw) ? readdirSync(raw).sort() : []) {
  const l = lanes[lane] = { exit: null, workers: 0, texts: 0, files: 0, tests: 0, failed: [], notLoaded: 0 }, forms = new Set();
  for (const file of readdirSync(join(raw, lane))) {
    if (file === 'failed.txt') l.notLoaded = readFileSync(join(raw, lane, file), 'utf8').trim().split('\n').length;
    if (file === 'exit.txt') l.exit = Number(readFileSync(join(raw, lane, file), 'utf8'));
    if (!file.endsWith('.jsonl')) continue;
    for await (const line of createInterface({ input: createReadStream(join(raw, lane, file)), crlfDelay: Infinity })) {
      let r; try { r = JSON.parse(line); } catch { continue; }
      if (r.kind === 'worker') { l.workers++; continue; }
      if (r.tooLong) { tooLong++; continue; }
      const key = `${r.refused ? 'no' : 'ok'} ${r.shape}`; forms.add(key); l.texts++;
      const own = kept.get(key) ?? {}; kept.set(key, own);
      own.first ??= r; if (!own.short || r.length < own.short.length) own.short = r; if (!own.long || r.length > own.long.length) own.long = r;
      // A place in the sources says more than one in a test.
      if (!own.first.at.some((p) => p.includes('/src/') || p.includes('/dist/')) && r.at.some((p) => p.includes('/src/') || p.includes('/dist/'))) own.first = r;
    }
  }
  l.forms = forms.size;
  const results = join(checkout, 'packages', lane, 'test-results');
  for (const file of existsSync(results) ? readdirSync(results).filter((f) => f.endsWith('.xml')) : []) {
    const xml = readFileSync(join(results, file), 'utf8'); l.files += (xml.match(/<testsuite /g) ?? []).length; l.tests += (xml.match(/<testcase /g) ?? []).length;
    for (const m of xml.matchAll(/<testcase ([^>]*)>\s*<(?:failure|error)/g)) l.failed.push(`${/classname="([^"]*)"/.exec(m[1])?.[1] ?? '?'}: ${(/ name="([^"]*)"/.exec(` ${m[1]}`)?.[1] ?? '?').slice(0, 160)}`);
  }
}
const texts = [...kept.values()].flatMap(({ first, short, long }) => [...new Map([first, short, long].map((r) => [r.text, r])).values()]);
writeFileSync(join(out, 'texts.jsonl'), texts.map((r) => `${JSON.stringify(r)}\n`).join(''));
const empty = Object.keys(lanes).filter((lane) => !lanes[lane].texts), ok = Object.keys(lanes).length > 0 && !empty.length;
writeFileSync(join(out, 'notes.json'), `${JSON.stringify({ name, ok, forms: kept.size, texts: texts.length, tooLong, lanes }, null, 1)}\n`);
for (const [lane, l] of Object.entries(lanes)) console.log(`${lane}: exit ${l.exit}, ${l.files} test files, ${l.workers} processes with the recorder, ${l.tests} tests, ${l.failed.length} failed, ${l.texts} texts noted in ${l.forms} forms${l.workers < l.files ? '   ATTENTION: fewer processes than files' : ''}${l.notLoaded ? `, not loaded in ${l.notLoaded}` : ''}`);
for (const l of Object.values(lanes)) for (const f of l.failed.slice(0, 40)) console.log(`  failed: ${f}`);
if (!ok) console.log(`::error::nothing noted${empty.length ? ` in ${empty.join(', ')}` : ''}`);
process.exitCode = ok ? 0 : 1;
