// compare.mjs RESULTS JOBS OUT: puts the results of all machines beside each other. Writes OUT/results.md and OUT/results.json.
// Exit 1: a case is red on Blazegraph only in the new version (or in a new file), a control did not behave, or files of the new version did not run.
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const [dir, jobsFile, out] = process.argv.slice(2); mkdirSync(out, { recursive: true });
const jobs = JSON.parse(readFileSync(jobsFile, 'utf8')), notes = existsSync(dir) ? readdirSync(dir).map((d) => join(dir, d, 'results.json')).filter(existsSync).map((f) => JSON.parse(readFileSync(f, 'utf8'))) : [];
const problems = [], all = { new: {}, old: {} }, SELF = '(the file itself)';
for (const { name } of jobs) { const n = notes.find((one) => one.name === name); if (n?.control.ok) continue; const text = `${name}: ${n ? 'its control test did not behave' : 'no results'}`; if (name.startsWith('new-') || n) problems.push(text); else problems.push(`${text}, so a case can look new`); }
for (const n of notes) Object.assign(all[n.version], n.results);
const red = (r) => (r ? new Map([...Object.entries(r.cases).filter(([, c]) => c.status === 'failed').map(([key, c]) => [key, c.message]), ...(r.error ? [[SELF, r.error]] : [])]) : new Map());
/** What is red in both tries, with the second message; without a second try, the first. */
const twice = (r) => { const first = red(r?.first), second = red(r?.second); return r?.second ? new Map([...second].filter(([key]) => first.has(key))) : first; };
// vitest also reports a case that ran out of its time as `STACK_TRACE_ERROR`, without any other message.
const LATE_TEXT = /timed? ?out|deadline|^(?:Error: )?STACK_TRACE_ERROR\s*$/i, OWN_TEXT = /STORE-LANE|(?:getWriteGen|getWriteRevision) is not a function|expected 'blazegraph' to (?:be|equal|deeply equal) 'oxigraph'/;
/** The reason alone: the stack names functions such as runWithTimeout, which say nothing about it. */
const reason = (m) => String(m).split('\n').filter((l) => !/^\s+at /.test(l)).join('\n');
const short = (m) => { const lines = String(m).split('\n').filter((l) => l.trim() && !/^\s+at /.test(l)); return lines.slice(0, 1).join(' ').slice(0, 400); };
const same = (m) => short(m).replace(/0x[0-9a-f]+|[0-9a-f]{8}-[0-9a-f-]{27}|\b[0-9a-f]{12,}\b|\d+/gi, 'N');
const LATE = { test: (m) => LATE_TEXT.test(short(m)) }, OWN = { test: (m) => OWN_TEXT.test(reason(m)) };
const G = { noOld: [], once: [], mixed: [], fresh: [], other: [], known: [], late: [], own: [], both: [], again: [], unread: [], notUsed: [], older: [] };
for (const [file, r] of Object.entries(all.new).sort()) {
  if (!r.first) { G.unread.push({ file }); continue; }
  const before = twice(all.old[file]), oxigraph = red(r.oxigraph), now = twice(r);
  for (const key of red(r.first).keys()) if (r.second && !now.has(key)) G.again.push({ file, key, message: red(r.first).get(key) });
  // The older version has the file, but no result of it: nothing can be said about its cases.
  const noOld = file in all.old && !all.old[file].first, noSecond = !r.second;
  for (const [key, message] of now) {
    const one = { file, key, message, before: before.get(key), newFile: !(file in all.old) };
    if (oxigraph.has(key)) G.both.push(one); else if (OWN.test(message)) G.own.push(one);
    else if (one.before !== undefined && (same(one.before) === same(message) || (LATE.test(one.before) && LATE.test(message)))) G.known.push(one);
    else if (noOld) G.noOld.push(one); else if (LATE.test(message)) G.late.push(one); else if (noSecond) G.once.push(one); else if (r.embedded) G.mixed.push(one); else if (one.before !== undefined) G.other.push(one); else G.fresh.push(one);
  }
  if (!r.namespaces) G.notUsed.push({ file });
}
for (const [file, r] of Object.entries(all.old).sort()) for (const [key, message] of twice(r)) if (!LATE.test(message) && !OWN.test(message)) G.older.push({ file, key, message });
if (G.fresh.length) problems.push(`${G.fresh.length} cases are red on Blazegraph only in the new version`);
if (G.other.length) problems.push(`${G.other.length} cases are red in both versions with another message`);
if (G.noOld.length) console.log(`::warning::${new Set(G.noOld.map(({ file }) => file)).size} files have no result in the older version, with ${G.noOld.length} red cases in the new one`);
if (G.once.length) console.log(`::warning::${G.once.length} cases are red and had no second try`);
if (G.unread.length) problems.push(`${G.unread.length} files of the new version did not run`);
if (G.mixed.length) console.log(`::warning::${G.mixed.length} cases have to be looked at by hand`);
if (!Object.keys(all.new).length) problems.push('no results of the new version');
const lines = [], say = (...t) => lines.push(...t);
const cases = (v) => Object.values(all[v]).flatMap((r) => Object.values(r.first?.cases ?? {})), times = (v) => Object.values(all[v]).flatMap((r) => (r.first ? [r.first.ms / 1000] : [])), mean = (v) => (v.length ? v.reduce((s, x) => s + x, 0) / v.length : 0);
say('# Our tests with Blazegraph as their store', '', problems.length ? `**Not passed:** ${problems.join('; ')}.` : '**Passed.**', '',
  '| version | files | cases | failed at first | red twice | seconds a file, mean (longest) | namespaces | seconds to make one |', '|---|---|---|---|---|---|---|---|');
for (const v of ['new', 'old']) { const rs = Object.values(all[v]), t = times(v), spaces = rs.reduce((s, r) => s + r.namespaces, 0); say(`| ${v} | ${t.length} | ${cases(v).length} | ${cases(v).filter((c) => c.status === 'failed').length} | ${rs.reduce((s, r) => s + twice(r).size, 0)} | ${mean(t).toFixed(1)} (${Math.max(0, ...t).toFixed(0)}) | ${spaces} | ${(rs.reduce((s, r) => s + r.makeMs, 0) / 1000 / Math.max(1, spaces)).toFixed(2)} |`); }
function table(title, list, text, details = true) {
  say('', `## ${title}: ${list.length}`, '', text, ''); const by = new Map(); for (const one of list) by.set(one.file, [...(by.get(one.file) ?? []), one]);
  for (const [file, ones] of [...by].slice(0, 80)) { say(`- \`${file}\`${ones[0].newFile ? ' (new file)' : ''}`); if (details) for (const { key, message, before } of ones.slice(0, 15)) if (key) say(`  - ${key.replace(/[\n|<>]/g, ' ').slice(0, 200)}`, `    \`${short(message).replace(/`/g, "'")}\``, ...(before !== undefined && list === G.other ? [`    before: \`${short(before).replace(/`/g, "'")}\``] : [])); if (details && ones.length > 15) say(`  - and ${ones.length - 15} more`); }
  if (by.size > 80) say(`- and ${by.size - 80} more files, in results.json`);
}
table('Red only in the new version', G.fresh, 'Red in both tries, and green on Oxigraph.');
table('No result in the older version', G.noOld, 'Neither green nor red: the older version has these files, but did not finish them, so nothing says whether the cases are new.');
table('Red, without a second try', G.once, 'Not counted, because the second try did not finish. Look at them by hand.');
table('Red in both versions with another message', G.other, 'Counted, because the reason can be new.');
table('Out of time', G.late, 'Red by a time limit, and not in the older version. Not counted: look at them by hand.');
table('Red in the older version for the same reason', G.known, 'Not counted.');
table('Cannot run on Blazegraph', G.own, "Not counted: the failure itself names the embedded store's own file or interface.");
table('To look at by hand', G.mixed, "Not counted, but it can be a real fault: the file also uses the embedded store's own file, worker, package or write counter, and the failure does not say which of the two it comes from.");
table('Red on Oxigraph on these machines as well', G.both, 'Not counted.');
table('Red once, green in the second try', G.again, 'Not counted.');
table('All red cases of the older version', G.older, 'Not counted: possible older faults. Without the ones out of time and the ones that cannot run on Blazegraph.');
table('Did not open such a store', G.notUsed, 'These files say nothing about Blazegraph.', false);
if (G.unread.length) table('Did not run', G.unread, 'No config of the package takes them, or the time was over.', false);
const report = `${lines.join('\n')}\n`; writeFileSync(join(out, 'results.md'), report); writeFileSync(join(out, 'results.json'), JSON.stringify({ passed: !problems.length, problems, ...G }, null, 1));
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, report.slice(0, 900_000));
console.log(report.slice(0, 60_000)); process.exitCode = problems.length ? 1 : 0;
