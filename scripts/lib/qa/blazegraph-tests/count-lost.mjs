// Throwaway: counts the answers of a store in which a row has no value for one of the question's names, and asks once more.
import { appendFileSync, mkdirSync } from 'node:fs';

const DIR = '/tmp/blazegraph-out/result';
const { now } = Date;
const wait = globalThis.setTimeout;
export const seen = globalThis[Symbol.for('blazegraph-tests-lost')] ??= { asked: 0, rows: 0, constructs: 0, incomplete: 0, lost: 0, again: 0, open: new Set(), notes: [] };

/** The question without its strings, names and comments. */
const bare = (sparql) => sparql.replace(/"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|<[^<>\s]*>|#[^\n]*/g, ' ');
const mayLeaveOut = (sparql) => /\b(?:OPTIONAL|UNION|UNDEF|BIND|AS|SERVICE|EXISTS)\b/i.test(bare(sparql));

function cells(text, tsv) {
  if (tsv) {
    const lines = text.split('\n'); const names = lines.shift().split('\t'); if (lines.at(-1) === '') lines.pop();
    const rows = lines.map((line) => line.split('\t'));
    return { rows: rows.length, bound: rows.reduce((sum, row) => sum + row.filter((one) => one !== '').length, 0), names, first: rows.find((row) => row.some((one) => one === '')) };
  }
  const { head, results } = JSON.parse(text);
  if (!results) return undefined;
  const names = head.vars ?? [];
  let bound = 0; let first;
  for (const row of results.bindings) { let own = 0; for (const name of names) if (row[name] !== undefined) own += 1; bound += own; if (own < names.length) first ??= names.filter((name) => row[name] === undefined); }
  return { rows: results.bindings.length, bound, names, first };
}

async function look(url, init, copy, fetch, tsv) {
  const text = await copy.text();
  const one = cells(text, tsv);
  if (!one) return;
  seen.rows += one.rows;
  if (one.bound === one.rows * one.names.length) return;
  seen.incomplete += 1;
  const sparql = String(init.body);
  const simple = !mayLeaveOut(sparql);
  if (!simple && seen.again >= 400) return;
  seen.again += 1;
  const again = [];
  for (let n = 0; n < (simple ? 3 : 1); n += 1) {
    const answer = await fetch(url, { method: init.method, headers: init.headers, body: init.body, signal: AbortSignal.timeout(30_000) });
    const two = answer.ok ? cells(await answer.text(), tsv) : undefined;
    again.push(two ? { rows: two.rows, bound: two.bound } : { status: answer.status });
  }
  const lost = again.some((two) => two.rows === one.rows && two.bound > one.bound);
  if (lost) seen.lost += 1;
  if (lost || (simple && seen.notes.length < 40)) seen.notes.push({ lost, simple, rows: one.rows, names: one.names.length, bound: one.bound, missing: one.first?.slice(0, 5), again, sparql: sparql.slice(0, 1500) });
}

/** Looks at a copy of the answer beside the caller. */
export function watch(url, init, answer, fetch) {
  const accept = String(init?.headers?.Accept ?? init?.headers?.accept ?? '');
  if (!answer.ok || init?.method !== 'POST' || typeof init.body !== 'string') return answer;
  if (/n-?quads/.test(accept)) { seen.constructs += 1; return answer; }
  const type = answer.headers.get('content-type') ?? '';
  if (!/sparql-results\+json|tab-separated/.test(type)) return answer;
  seen.asked += 1;
  const work = look(url, init, answer.clone(), fetch, /tab-separated/.test(type)).catch((error) => { if (seen.notes.length < 40) seen.notes.push({ error: String(error).slice(0, 200) }); });
  seen.open.add(work); void work.finally(() => seen.open.delete(work));
  return answer;
}

export async function write(file) {
  const until = now() + 15_000;
  while (seen.open.size && now() < until) await new Promise((next) => { wait(next, 20); });
  mkdirSync(DIR, { recursive: true });
  const { asked, rows, constructs, incomplete, lost, again, notes } = seen;
  appendFileSync(`${DIR}/lost-${process.pid}.jsonl`, `${JSON.stringify({ file, asked, rows, constructs, incomplete, lost, again, open: seen.open.size, notes })}\n`);
  Object.assign(seen, { asked: 0, rows: 0, constructs: 0, incomplete: 0, lost: 0, again: 0, notes: [] });
}
