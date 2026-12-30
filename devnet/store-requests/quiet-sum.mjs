// quiet-sum.mjs FOLDER: the table for quiet.jsonl, and the chain requests that queries of node 6 made.
import { readFileSync } from 'node:fs';
const out = process.argv[2], all = readFileSync(`${out}/quiet.jsonl`, 'utf8').trim().split('\n').map((l) => JSON.parse(l)), q = all.filter((r) => r.kind === 'query');
const at = (v, p) => { const s = [...v].sort((a, b) => a - b); return s.length ? s[Math.min(s.length - 1, Math.floor(s.length * p))].toFixed(1) : '-'; };
for (const phase of ['spread', 'burst']) for (const which of ['public', 'private']) {
  const rows = q.filter((r) => r.phase === phase && r.which === which), ms = rows.filter((r) => r.ok).map((r) => r.ms);
  console.log(`${phase} ${which}: ${rows.length} queries, ${rows.length - ms.length} failed, middle ${at(ms, 0.5)} ms, 90% ${at(ms, 0.9)} ms, 99% ${at(ms, 0.99)} ms, over 50 ms: ${ms.filter((x) => x > 50).length}`);
}
const changes = all.filter((r) => r.kind === 'change');
for (const [i, c] of changes.entries()) {
  const until = changes[i + 1]?.sent ?? Infinity, rows = q.filter((r) => r.phase === c.verb && r.at >= c.sent && r.at < until), want = c.verb === 'add-participant';
  const last = rows.filter((r) => r.ok !== want).at(-1), first = rows.find((r) => r.ok === want);
  console.log(`${c.verb}: HTTP ${c.status}, answered after ${c.answered - c.sent} ms; first ${want ? 'answer' : 'refusal'} ${first ? first.at - c.sent : '-'} ms after the call, last ${want ? 'refusal' : 'answer'} ${last ? last.at - c.sent : '-'} ms after it (${last ? last.at - c.answered : '-'} ms after the owner's node had answered)`);
}
let log = ''; try { log = readFileSync(`${out}/node6.log`, 'utf8'); } catch { /* no log */ }
const from = q[0]?.at, to = q.filter((r) => r.phase === 'burst').at(-1)?.at, used = {};
for (const [, day, time, consumer, count] of log.matchAll(/^(\S+) (\S+) .*rpc_usage_by_consumer method=\S+ consumer=(\S+) count=(\d+)/gm)) { const t = Date.parse(`${day}T${time}Z`); if (t >= from && t <= to + 60_000) used[consumer] = (used[consumer] ?? 0) + Number(count); }
console.log(`chain requests of node 6 while it was asked: ${Object.values(used).reduce((a, b) => a + b, 0)}, of them for queries ${Object.entries(used).filter(([k]) => k.endsWith('cgAuth.query')).reduce((a, [, v]) => a + v, 0)}`);
console.log(JSON.stringify(used));
