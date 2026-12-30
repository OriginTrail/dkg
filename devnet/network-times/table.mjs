#!/usr/bin/env node
// table.mjs kpis|updates|private|moved|timeout DIR: one table from the result files of all machines; written to network-tests.md and .json and printed.
// "new" is the commit under test, "old" the release before it.
//
// kpis    For each number the middle value of each network, then the middle, lowest and highest of those per version. "worse" needs more than 10 %
//         and more networks on that side than chance gives; the run never fails for a number.
import { appendFileSync, existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const [what, dir] = process.argv.slice(2), { env } = process;
if (!['kpis', 'updates', 'private', 'moved', 'timeout'].includes(what) || !dir) throw new Error('usage: table.mjs kpis|updates|private|moved|timeout DIR');
const results = new Map((existsSync(dir) ? readdirSync(dir) : []).filter((file) => file.endsWith('.json')).map((file) => [file.replace(/\.json$/, ''), JSON.parse(readFileSync(join(dir, file), 'utf8'))]));
const jobs = JSON.parse(env.JOBS || '[]'), missing = jobs.map(({ name }) => name).filter((name) => !results.has(name));
const lines = [], problems = [], put = (...text) => lines.push(...text), cellText = (text) => String(text).replace(/\|/g, '/').replace(/\s+/g, ' ');
put(`# ${{ kpis: 'Times of three Edges', updates: 'How soon other nodes have new assets and versions', private: 'How soon a new member has many assets', moved: 'A node that has moved, and one that is gone', timeout: 'Shares and publishes after one update of the store ran out of time' }[what]}`, '', `Commit ${(env.COMMIT ?? 'unknown').slice(0, 10)}.${missing.length ? ` No result from: ${missing.join(', ')}.` : ''}`, '');
for (const name of missing) problems.push(`${name}: no result`);

function kpis() {
  const sides = { old: [], new: [] };
  for (const [name, result] of results) { const side = /^kpi-(old|new)/.exec(name)?.[1]; if (side) sides[side].push({ name, ...result }); if (result.failed?.length) problems.push(`${name}: ${result.failed.join(', ')} failed`); }
  const middle = (v) => { const s = [...v].sort((a, b) => a - b), n = s.length; return n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2; }, round = (x) => (Math.abs(x) >= 100 ? Math.round(x) : Math.round(x * 10) / 10);
  for (const side of ['old', 'new']) put(`${side === 'old' ? 'Old' : 'New'}: ${sides[side].length} networks, ${[...new Set(sides[side].flatMap(({ versions }) => Object.values(versions ?? {})))].map((v) => (side === 'new' ? v.replace(/^\S+/, 'commit') : v)).join(', ') || 'no version known'}.`, '');
  if (sides.old.length < 6 || sides.new.length < 6) put('**Fewer than six networks on a side: too few to say how large a difference is.**', '');
  put('Each cell: the middle of the networks (lowest to highest; number of networks).', '', '| number | old | new | change | |', '|---|---|---|---|---|');
  const names = [...new Set([...sides.old, ...sides.new].flatMap(({ numbers }) => Object.keys(numbers ?? {})))].sort((a, b) => a[0].localeCompare(b[0])), rows = [];
  for (const name of names) {
    const [before, after] = ['old', 'new'].map((side) => sides[side].map(({ numbers }) => numbers?.[name]?.middle).filter(Number.isFinite));
    const cell = (v) => (v.length ? `${round(middle(v))} (${round(Math.min(...v))} to ${round(Math.max(...v))}; ${v.length})` : '-'), both = before.length > 0 && after.length > 0;
    const change = both && middle(before) !== 0 ? 100 * (middle(after) - middle(before)) / Math.abs(middle(before)) : undefined;
    // Of all pairs of an old and a new network, the share in which the new one is higher: half of them if nothing changed.
    const higher = both ? after.flatMap((y) => before.map((x) => (y > x ? 1 : y === x ? 0.5 : 0))).reduce((sum, x) => sum + x, 0) / (after.length * before.length) : undefined;
    const upIsGood = /on the first try/.test(name), neutral = /confirmed assets in the graph|tries a publish/.test(name), up = change > 10 && higher >= 0.8, down = change < -10 && higher <= 0.2;
    const verdict = neutral || (!up && !down) ? (Math.abs(change) > 10 && !neutral ? 'within the spread' : '') : up === upIsGood ? 'better' : 'WORSE';
    rows.push({ name, before, after, change, higher, verdict }); put(`| ${name} | ${cell(before)} | ${cell(after)} | ${change === undefined ? '-' : `${change > 0 ? '+' : ''}${Math.round(change)}%`} | ${verdict === 'WORSE' ? '**WORSE**' : verdict} |`);
  }
  const worse = rows.filter(({ verdict }) => verdict === 'WORSE'); put('', worse.length ? `More than 10% worse in most networks: ${worse.map(({ name }) => name).join('; ')}.` : 'No number is more than 10% worse in most networks.');
  machines(); return { rows };
}

/** How fast the machines of both sides were: a difference there shows in every time that depends on computing. */
function machines() {
  const sides = { old: [], new: [] };
  for (const [name, { machine }] of results) { const side = /-(old|new)/.exec(name)?.[1]; if (side && machine) sides[side].push(machine); }
  if (!sides.old.length || !sides.new.length) return;
  const mean = (v) => v.reduce((sum, x) => sum + x, 0) / v.length, told = (v) => `mean ${mean(v.map(({ ms }) => ms)).toFixed(1)} ms (${v.map(({ ms }) => ms).sort((a, b) => a - b).join(', ')}; ${[...new Set(v.map(({ cpu }) => cpu))].join(', ')})`;
  const change = 100 * (mean(sides.new.map(({ ms }) => ms)) / mean(sides.old.map(({ ms }) => ms)) - 1);
  put('', `Speed of the machines with one thread, smaller is faster. Old: ${told(sides.old)}. New: ${told(sides.new)}. ${Math.abs(change) > 5 ? `**The new version ran on ${change > 0 ? 'slower' : 'faster'} machines (${Math.round(Math.abs(change))}%): run again before a difference of this size counts.**` : 'Both sides ran on machines of about the same speed.'}`);
}

/** private: until a member has all assets of a burst, by the time since it joined. */
function bursts() {
  const groups = new Map(), mean = (v) => (v.length ? (v.reduce((s, x) => s + x, 0) / v.length).toFixed(1) : '-');
  for (const [name, result] of results) {
    if (result.failed?.length) problems.push(`${name}: ${result.failed.join(', ')} failed`);
    put(`- ${name}: ${result.delay}`);
    for (const s of result.series ?? []) { const key = `${s.phase}, ${String(s.wait).padStart(2)} s after joining`, side = /-(old|new)/.exec(name)?.[1]; if (!groups.has(key)) groups.set(key, { old: [], new: [] }); groups.get(key)[side]?.push(s); }
  }
  put('', '| burst | old: all there after the last publish, mean (longest; n) | new | old: mean of one asset | new |', '|---|---|---|---|---|');
  for (const [key, g] of [...groups].sort()) {
    const all = (v) => `${mean(v.map((s) => s.settledSeconds))} s (${Math.max(0, ...v.map((s) => s.settledSeconds))}; ${v.length})`;
    put(`| ${key} | ${all(g.old)} | ${all(g.new)} | ${mean(g.old.map((s) => s.meanSeconds))} s | ${mean(g.new.map((s) => s.meanSeconds))} s |`);
  }
  machines(); return { groups: Object.fromEntries(groups) };
}

/** moved: each number of a round or a call, side by side: the middle value (slowest; how many, and how often it did not work in time). */
function moves() {
  const groups = new Map(), sideOf = (name) => /-(old|new)/.exec(name)?.[1], add = (key, side, value) => { if (!groups.has(key)) groups.set(key, { old: [], new: [] }); groups.get(key)[side]?.push(value); };
  for (const [name, result] of results) {
    const side = sideOf(name); if (result.failed?.length) problems.push(`${name}: ${result.failed.join(', ')} failed`);
    put(`- ${name}: ${Object.values(result.versions ?? {})[0] ?? 'no version'}; ${result.delay}${(result.notes ?? []).map(({ text }) => `; ${cellText(text)}`).join('')}`);
    for (const r of result.rounds ?? []) {
      if (r.way === 'asked') { add(`${r.phase}: A is told to connect, until it is (s)`, side, r.connectedSeconds); add(`${r.phase}: slowest answer to that (s)`, side, r.slowestAnswerSeconds); }
      else { add(`${r.phase}: until A is connected by itself, from B's start (s)`, side, r.connectedSeconds); add(`${r.phase}: until A shows B's new asset (s)`, side, r.publishedSeconds); add(`${r.phase}: until B shows A's share (s)`, side, r.sharedSeconds); }
    }
    for (const c of result.calls ?? []) if (c.phase.startsWith('gone')) add(`${c.phase}: ${c.what} (s)`, side, c.seconds);
    for (const t of result.traffic ?? []) for (const [what, n] of [['lookups of B', t.lookups], ['of them past the kept answer', t.refreshes], ['questions to other nodes', t.asked], ["connection packets to B's address", t.packets]]) add(`${t.phase}: ${what} a minute`, side, Math.round(10 * n / t.minutes) / 10);
  }
  const cell = (v) => { const s = v.filter((x) => x !== null).sort((a, b) => a - b), late = v.length - s.length; return v.length ? `${s.length ? `${s[s.length >> 1]} (${s.at(-1)}; ${s.length})` : '-'}${late ? ` **${late} not in time**` : ''}` : '-'; };
  put('', '| what | old: middle (highest; n) | new |', '|---|---|---|'); for (const [key, g] of groups) put(`| ${key} | ${cell(g.old)} | ${cell(g.new)} |`);
  const words = {}; for (const [name, result] of results) for (const c of result.calls ?? []) if (c.status !== 200) { const key = `${sideOf(name)}, ${c.phase}, ${c.what}: ${c.status} ${cellText(c.answer ?? '').slice(0, 60)}`; words[key] = (words[key] ?? 0) + 1; }
  put('', 'Answers other than 200:', '', ...Object.entries(words).sort().map(([key, n]) => `- ${n} times: ${key}`));
  machines(); return { groups: Object.fromEntries(groups), answers: words };
}

/** timeout: refusals, waits and confirmations of each part, one cell per network, then the reasons. */
function timeouts() {
  const nets = [...results].map(([name, r]) => ({ name, side: /-(old|new)/.exec(name)?.[1], ...r })).sort((a, b) => a.name.localeCompare(b.name)), sides = ['old', 'new'];
  const s = (ms) => (ms / 1000).toFixed(1), at = (v, p) => { const x = [...v].sort((a, b) => a - b); return x[Math.min(x.length - 1, Math.floor(x.length * p))]; };
  for (const n of nets) {
    if (n.failed?.length) problems.push(`${n.name}: ${n.failed.join(', ')} failed`);
    const t = n.timeouts?.[0]; put(`- ${n.name}: ${[...new Set(Object.values(n.versions ?? {}))].join(' and ') || 'no version'}; ${n.delay}${(n.notes ?? []).map(({ text }) => `; ${cellText(text)}`).join('')}`);
    put(`  - ${t?.happened ? `the update for ${t.graphs.join(', ')} got no answer; the node gave up after ${t.seconds} s and answered the request with "${cellText(t.answer)}"; other updates without an answer meanwhile: ${t.otherBrokenUpdates}` : '**no update ran out of time**'}`);
    if (!t?.happened) problems.push(`${n.name}: no update ran out of time`);
  }
  const rows = (title, value) => put(`| ${title} | ${sides.map((side) => nets.filter((n) => n.side === side).map((n) => value(n) ?? '-').join(' ; ') || '-').join(' | ')} |`), words = {};
  put('', 'Each cell: one value per network.', '', '| part, what | old | new |', '|---|---|---|');
  for (const phase of ['control', 'after', 'later']) {
    const of = (n) => (n.phases ?? []).find((p) => p.phase === phase);
    for (const who of ['node5', 'node6', 'node7']) {
      const row = (n) => of(n)?.shares[who], name = `${phase}, ${who === 'node5' ? 'the author' : `member ${who}`}`;
      rows(`${name}: share calls refused, of all`, (n) => row(n) && `${row(n).refused} of ${row(n).calls.length}`);
      rows(`${name}: shares given up after ten calls, or broken off`, (n) => row(n) && row(n).lost + row(n).errors);
      rows(`${name}: one share call, middle / slowest (s)`, (n) => row(n)?.calls.length && `${s(at(row(n).calls, 0.5))} / ${s(at(row(n).calls, 1))}`);
      if (who === 'node5') rows(`${name}: until a share worked, middle / slowest (s)`, (n) => row(n)?.doneMs.length && `${s(at(row(n).doneMs, 0.5))} / ${s(at(row(n).doneMs, 1))}`);
      rows(`${name}: lines about it in its log`, (n) => row(n) && (row(n).logged ?? 'a new log file'));
    }
    rows(`${phase}, publishes: confirmed, of all`, (n) => of(n) && `${of(n).publishes.confirmed} of ${of(n).publishes.asked}`);
    rows(`${phase}, publishes: tried again (in how many)`, (n) => of(n) && `${of(n).publishes.again} (${of(n).publishes.againJobs})`);
    rows(`${phase}, publishes: until all were confirmed (s)`, (n) => of(n) && (of(n).publishes.allConfirmedSeconds ?? '**not all**'));
    rows(`${phase}, the author's store: updates; without an answer; refused`, (n) => of(n) && `${of(n).store.updates}; ${of(n).store.brokenUpdates}; ${of(n).store.refusedUpdates}`);
    for (const n of nets) {
      const p = of(n); if (!p) { problems.push(`${n.name}: no result for "${phase}"`); continue; }
      const add = (who, list) => { for (const [text, k] of Object.entries(list ?? {})) { const key = `${n.side}, ${phase}, ${who}: ${cellText(text)}`; words[key] = (words[key] ?? 0) + k; } };
      for (const who of ['node5', 'node6', 'node7']) add(`share of ${who}`, p.shares[who].reasons); add('publish', p.publishes.reasons); add('queueing a publish', p.publishes.queueReasons);
      // An update without an answer in the first part would have caused there what the later parts are to show.
      if (phase === 'control' && p.store.brokenUpdates) problems.push(`${n.name}: ${p.store.brokenUpdates} update(s) without an answer before the test`);
    }
  }
  const gone = (n) => n.removals?.[0];
  rows('removal: shares that reached node7 before it, of all', (n) => gone(n) && `${gone(n).before.reached} of ${gone(n).before.shared}`);
  for (const [part, told] of [['after', 'started right after the answer'], ['later', 'started 40 s after the answer']]) for (const [who, name] of [['node5', 'the author'], ['node6', 'the other member']]) rows(`removal, shares of ${name}, ${told}: reached node7, of all`, (n) => { const x = gone(n)?.[part][who]; return x && (x.reached ? `**${x.reached} of ${x.shared}**` : `0 of ${x.shared}`); });
  rows('removal: shares after it that the others have, of all', (n) => gone(n) && `${gone(n).othersHave} of ${gone(n).othersShould}`);
  rows("removal: until the other member's list is without node7 (s)", (n) => gone(n)?.listedWithout.node6);
  rows('removal: share calls refused', (n) => gone(n)?.refused);
  for (const n of nets) {
    const g = gone(n); if (!g) { problems.push(`${n.name}: no result for the removal`); continue; }
    for (const part of ['after', 'later']) for (const who of ['node5', 'node6']) if (g[part][who].reached) problems.push(`${n.name}: ${g[part][who].reached} share(s) of ${who} reached the removed member`);
    if (!g.before.reached || !g.othersHave || !g.looks) problems.push(`${n.name}: the check of the removal proves nothing: too little travelled, or node7's store did not answer`);
  }
  put('', 'Reasons of refused calls and of publishes that were tried again:', '', ...(Object.keys(words).length ? Object.entries(words).sort().map(([key, k]) => `- ${k} times: ${key}`) : ['- none']));
  machines(); return { networks: nets, reasons: words };
}

const data = what === 'private' ? bursts() : what === 'moved' ? moves() : what === 'timeout' ? timeouts() : kpis();
put('', problems.length ? `**Not passed:** ${problems.length} point(s): ${problems.slice(0, 12).map(cellText).join('; ')}${problems.length > 12 ? '; …' : ''}` : '**Passed.**');
const text = `${lines.join('\n')}\n`;
writeFileSync('network-tests.md', text); writeFileSync('network-tests.json', `${JSON.stringify({ what, commit: env.COMMIT ?? null, passed: problems.length === 0, problems, ...data }, null, 1)}\n`);
if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, text.slice(0, 900_000));
console.log(text); process.exitCode = problems.length ? 1 : 0;
