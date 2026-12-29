#!/usr/bin/env node
// table.mjs DIR: the values of all machines side by side; written to publish-load.md and publish-load.json (every single value) and printed.
// For each number: the middle value of each network, all of them, then the middle of those, and the share of pairs in which the new version is higher (half: no difference).
// It marks what is more than 10 % worse; it fails only when results are missing.
import { appendFileSync, existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const [dir] = process.argv.slice(2), { env } = process, results = (existsSync(dir) ? readdirSync(dir) : []).filter((f) => f.endsWith('.json')).map((f) => JSON.parse(readFileSync(join(dir, f), 'utf8')));
const jobs = JSON.parse(env.JOBS || '[]'), problems = jobs.filter(({ name }) => !results.some((r) => r.name === name)).map(({ name }) => `${name}: no result`), out = [], put = (...t) => out.push(...t);
const sides = Object.fromEntries(['old', 'new'].map((v) => [v, results.filter((r) => r.job.version === v).sort((a, b) => a.name.localeCompare(b.name, 'en', { numeric: true }))]));
for (const r of results) if (r.failed.length) problems.push(`${r.name}: ${r.failed.join(', ')} failed`);
const at = (v, q) => { if (!v.length) return undefined; const s = [...v].sort((a, b) => a - b), i = (s.length - 1) * q, l = Math.floor(i); return s[l] + (s[Math.ceil(i)] - s[l]) * (i - l); }, middle = (v) => at(v, 0.5);
const show = (x) => (x === undefined ? '-' : Math.abs(x) >= 100 ? String(Math.round(x)) : String(Math.round(x * 10) / 10)), sum = (v) => v.reduce((a, b) => a + b, 0);
const KIND = { 1: 'Oxigraph', 2: 'Oxigraph, publishes itself', 3: 'Blazegraph, publishes itself', 4: 'Blazegraph' };
/** The wait below which a share q of the waits of a lane lie: upper bound of its bucket. */
const waited = (lane, q) => { const all = Object.entries(lane ?? {}).map(([k, n]) => [k === 'inf' ? 10_001 : Number(k), n]).sort((a, b) => a[0] - b[0]), total = sum(all.map(([, n]) => n)); let seen = 0; for (const [ms, n] of all) { seen += n; if (seen >= q * total) return ms; } return undefined; };
const all = (p, key, field) => Object.values(p[key]).flatMap((x) => x[field]);
const share = (part, whole) => (whole ? 100 * part / whole : undefined);
/** [name, value of one phase of one network, whether a higher value is worse, better (-1), or neither (0)] */
const rows = [];
for (const n of [2, 3]) rows.push([`Core ${n} (${KIND[n].split(',')[0]}): its own publish, ms, middle`, (p) => middle(p.own[n]?.publishMs ?? []), 1], [`Core ${n}: its own publish, ms, slowest tenth from`, (p) => at(p.own[n]?.publishMs ?? [], 0.9), 1], [`Core ${n}: its own share, ms, middle`, (p) => middle(p.own[n]?.shareMs ?? []), 1], [`Core ${n}: its own publishes done`, (p) => p.own[n]?.publishMs.length, -1], [`Core ${n}: its own publishes that needed another try or failed`, (p) => (p.own[n] ? p.own[n].again + p.own[n].failed : undefined), 1]);
for (const n of [1, 2, 3, 4]) {
  const asked = (p) => p.confirm[n].ms.length + p.confirm[n].declinedMs.length + p.confirm[n].failed, busy = (p) => asked(p) > 0;
  rows.push([`Core ${n} (${KIND[n]}): a confirmation for others, ms, middle`, (p) => middle(p.confirm[n].ms), 1], [`Core ${n}: a confirmation for others, ms, slowest tenth from`, (p) => at(p.confirm[n].ms, 0.9), 1], [`Core ${n}: slowest twentieth from`, (p) => at(p.confirm[n].ms, 0.95), 1],
    [`Core ${n}: declined or failed, % of what it was asked`, (p) => (busy(p) ? share(asked(p) - p.confirm[n].ms.length, asked(p)) : undefined), 1], [`Core ${n}: confirmations for others`, (p) => p.confirm[n].ms.length, -1], [`Core ${n}: until its confirmation is with an Edge, ms, middle`, (p) => middle(p.answer[n].ms), 1]);
}
rows.push(['Edges: until they have enough confirmations, ms, middle', (p) => middle([5, 6].flatMap((n) => p.rounds[n]?.ms ?? [])), 1], ['Edges: the same, slowest tenth from', (p) => at([5, 6].flatMap((n) => p.rounds[n]?.ms ?? []), 0.9), 1], ['Edges: rounds without enough confirmations', (p) => (Object.keys(p.others).length ? sum([5, 6].map((n) => p.rounds[n]?.failed ?? 0)) : undefined), 1],
  ['Edges: a publish, ms, middle', (p) => middle(all(p, 'others', 'publishMs')), 1], ['Edges: a publish, ms, slowest tenth from', (p) => at(all(p, 'others', 'publishMs'), 0.9), 1], ['Edges: publishes done', (p) => (Object.keys(p.others).length ? all(p, 'others', 'publishMs').length : undefined), -1], ['Edges: publishes that needed another try or failed', (p) => (Object.keys(p.others).length ? sum(Object.values(p.others).map((x) => x.again + x.failed)) : undefined), 1]);
for (const n of [2, 3]) for (const lane of ['ack', 'normal', 'background']) rows.push([`Core ${n}: store queue, lane ${lane}, 95 of 100 waited at most, ms`, (p) => waited(p.queue[n]?.waits[`store/${lane}`], 0.95), 1], [`Core ${n}: store queue, lane ${lane}, refused`, (p) => sum(Object.entries(p.queue[n]?.refused ?? {}).filter(([k]) => k.startsWith(`store/${lane}/`)).map(([, v]) => v)), 1]);
rows.push(['The machine: processors busy, %', (p) => p.processorsBusy, 0]);

put('# Confirmations for others beside a Core\'s own publishes', '', `Commit ${(env.COMMIT ?? '').slice(0, 10)}. "new" has the change of the store's queue, "old" is the same build without it. ${sides.old.length} old and ${sides.new.length} new networks${results[0]?.job.slots ? `, ${results[0].job.slots} store slots` : ''}.`, '');
if (sides.old.length < 6 || sides.new.length < 6) put('**Fewer than six networks on a side: too few to say how large a difference is.**', '');
const kept = {};
for (const [name, text] of [['alone', 'Only Cores 2 and 3 publish'], ['usual', 'Two Edges publish beside them'], ['slow', `The same with a slow store (${[...new Set(results.flatMap((r) => r.notes ?? []).map((t) => t.split(';')[0]))].join(', ')})`]]) {
  const phase = (v) => sides[v].map((r) => r.phases.find((p) => p.name === name)).filter(Boolean), old = phase('old'), now = phase('new'); if (!old.length && !now.length) continue;
  put(`## ${text}`, '', '| number | old: each network | new: each network | old | new | change | new higher | |', '|---|---|---|---|---|---|---|---|'); const worse = [];
  for (const [label, value, bad] of rows) {
    const [a, b] = [old, now].map((list) => list.map(value).filter((x) => x !== undefined)); if (!a.length && !b.length) continue; if (![...a, ...b].some((x) => x !== 0)) continue;
    const [x, y] = [middle(a), middle(b)], change = x ? 100 * (y - x) / x : undefined, higher = a.length && b.length ? sum(b.flatMap((m) => a.map((k) => (m > k ? 1 : m === k ? 0.5 : 0)))) / (a.length * b.length) : undefined;
    const up = change === undefined ? y > (x ?? 0) : change > 10, down = change < -10, clear = higher >= 0.8 || higher <= 0.2, mark = !bad || (!up && !down) ? '' : (up ? bad > 0 : bad < 0) ? (clear ? 'WORSE' : 'worse, within the spread') : clear ? 'better' : 'better, within the spread';
    if (mark === 'WORSE') worse.push(label); (kept[name] ??= []).push({ label, old: a, new: b, change, higher, mark });
    put(`| ${label} | ${a.map(show).join(' ')} | ${b.map(show).join(' ')} | ${show(x)} | ${show(y)} | ${change === undefined ? '-' : `${change > 0 ? '+' : ''}${Math.round(change)}%`} | ${higher === undefined ? '-' : higher.toFixed(2)} | ${mark} |`);
  }
  put('', worse.length ? `More than 10% worse in most networks: ${worse.join('; ')}.` : 'Nothing is more than 10% worse in most networks.', '');
  for (const v of ['old', 'new']) {
    const why = {}; for (const p of phase(v)) for (const c of Object.values(p.confirm)) for (const [k, n] of Object.entries(c.why)) why[k] = (why[k] ?? 0) + n;
    const codes = {}; for (const p of phase(v)) for (const c of [...Object.values(p.own), ...Object.values(p.others)]) for (const [k, n] of Object.entries(c.codes)) codes[k] = (codes[k] ?? 0) + n;
    const text = (o) => Object.entries(o).sort((a, b) => b[1] - a[1]).slice(0, 6).map(([k, n]) => `${n} x ${k.replace(/\|/g, '/')}`).join('; ') || 'none'; put(`- ${v}: confirmations declined or failed: ${text(why)}. Publishes that did not go through at once: ${text(codes)}.`);
  }
  put('');
}
put(problems.length ? `**Not complete:** ${problems.join('; ')}` : '**All networks gave their numbers.**');
const text = `${out.join('\n')}\n`; writeFileSync('publish-load.md', text); writeFileSync('publish-load.json', JSON.stringify({ commit: env.COMMIT ?? null, problems, table: kept, networks: results }));
if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, text.slice(0, 900_000));
console.log(text); process.exitCode = problems.length ? 1 : 0;
