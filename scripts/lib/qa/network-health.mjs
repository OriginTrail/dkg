// Read network-tests.json as observations, including the advisory rows that GitHub allows to fail.
// The manifest is the one at the tested commit. Never infer completeness from a green workflow.
import { planJobs, rootScript, suitesFromManifest } from './devnet-suites.mjs';
import { decodeResult, fullStoreLayout } from './network-report.mjs';

export const REPOSITORY = 'OriginTrail/dkg';
// A test with the right name but a different command cannot demonstrate a repair.
// A store-only Vitest -t filter in either the manifest or package.json can omit arrival and expiration.
const repairs = new Map([
  ['answers-expired-shares', (suite, scripts) => suite.env?.DKG_REQUIRE_ALL_STORES === '1'
    && !suite.script && suite.pnpm === undefined && !suite.args?.length
    && scripts?.[rootScript(suite)] === 'vitest run --config devnet/answers-expired-shares/vitest.config.ts'],
  ['rfc38-member-from-member', suite => suite.script === 'scripts/devnet-test-rfc38-late-joiner.sh'
    && suite.args?.length === 1 && suite.args[0] === 'member-from-member'],
]);
export const FIXES = [...repairs.keys()];
export const DAYS = 7;
export const isSHA = sha => typeof sha === 'string' && /^[0-9a-f]{40}$/.test(sha);
export const positive = n => Number.isSafeInteger(n) && n > 0;
const executed = state => state === 'pass' || state === 'fail';

function coversFix(suite, scripts) {
  const check = repairs.get(suite.id);
  if (!check) return true;
  if (!suite.extra || suite.network === 'none' || (suite.args !== undefined && !Array.isArray(suite.args))) return false;
  return check(suite, scripts);
}

function status(row, job, commit, attempt, kind) {
  if (!row) return 'missing';
  if (kind === 'missing' || kind === 'invalid') return kind;
  if (row.commit !== commit || row.job !== job.name || row.advisory !== job.advisory || row.attempt !== attempt
    || row.problem !== null || !Number.isSafeInteger(row.notRun) || row.notRun < 0
    || row.passed !== (kind === 'pass') || typeof row.note !== 'string') return 'invalid';
  if (job.network === 'none' ? row.stores !== 'no devnet' : !fullStoreLayout(row.stores)) return 'invalid';
  if (kind === 'skipped') return kind;
  if (row.notRun > 0) return 'unexercised';
  return kind;
}

// link is present only for the scheduled dispatcher. Its identity comes from the parent run, never from a
// child's branch name or time of day. A manual candidate and its comparison are ineligible for promotion.
export function observation({ run, manifest, scripts, table, link }) {
  const { id, head_sha: commit, run_attempt: attempt, conclusion } = run;
  const suites = suitesFromManifest(manifest);
  const ids = suites.map(s => s.id);
  if (!positive(id) || !isSHA(commit) || !positive(attempt) || table.commit !== commit || !Array.isArray(table.rows)
    || !ids.length || ids.some(name => typeof name !== 'string' || !/^[\w-]+$/.test(name)) || new Set(ids).size !== ids.length) {
    throw new Error('Invalid network table, commit or manifest');
  }
  const jobs = planJobs(suites, { selection: run.path === '.github/workflows/ci.yml' ? 'night' : 'all' });
  const planned = new Set(jobs.flatMap(job => job.suites));
  if (planned.size !== ids.length || !ids.every(id => planned.has(id))) throw new Error('Invalid suite plan');
  const byId = Map.groupBy(table.rows, row => row?.id);
  const rows = jobs.flatMap(job => job.suites.map(id => {
    const [row, duplicate] = byId.get(id) ?? [];
    const suite = suites.find(s => s.id === id);
    const { kind, exit } = decodeResult(row?.result);
    const state = duplicate ? 'unstable' : coversFix(suite, scripts) ? status(row, job, commit, attempt, kind) : 'invalid';
    // A legacy exit is still red. Only this suite's pass/fail comparison is inconclusive.
    const overlapUnknown = id === 'one-graph-promotion' && table.tracksPromotionOverlap !== true
      && state === 'fail' && Boolean(exit);
    return { id, job: job.name, advisory: job.advisory, state, overlapUnknown, known: Boolean(suite.known || row?.known) };
  }));
  const complete = byId.size === ids.length && table.rows.length === ids.length && rows.every(row => executed(row.state));
  const comparable = complete && attempt === 1 && (!link || link.attempt === 1);
  const clean = comparable && conclusion === 'success' && table.networkResult === 'success' && table.passed === true
    && (!link || link.conclusion === 'success')
    && rows.every(row => row.advisory || row.state === 'pass');
  return { id, commit, attempt, conclusion, date: run.created_at.slice(0, 10), createdAt: run.created_at, link, complete, comparable, clean, rows };
}

const dayOf = date => new Date(date).toISOString().slice(0, 10);

function consecutive(nights) {
  const seen = new Set();
  for (const [i, night] of nights.entries()) {
    const { link } = night;
    if (night.error || !night.clean || link.parent === night.id || seen.has(link.parent) || seen.has(night.id)) return i;
    seen.add(link.parent);
    seen.add(night.id);
  }
  return nights.length;
}

// A gap starts a new sequence. One change on each side is not a flip and a return.
function unstableHistory(states) {
  let changes = 0;
  let previous;
  for (const state of states) {
    if (!executed(state)) changes = 0;
    else if (executed(previous) && state !== previous && ++changes === 2) return true;
    previous = state;
  }
  return false;
}

function trend(states) {
  const [now, last] = states;
  if (now === 'pass' && last === 'fail') return 'recovered';
  if (now === 'fail') return last === 'fail' ? 'repeated failure' : last === 'pass' ? 'new failure' : 'failure';
  return now;
}

// A candidate compares two explicitly chosen runs. Scheduled reports compare adjacent UTC dates only.
function calendarWeek(nights) {
  const [current, ...history] = nights;
  const start = Date.parse(current.link.date);
  const byDate = Map.groupBy(history, n => n.link?.date);
  const week = [byDate.has(current.link.date) ? { ...current, error: 'Duplicate dispatchers' } : current];
  const missing = history.find(n => !n.link)?.error ?? 'Missing scheduled night';
  for (let i = 1; i < DAYS; i++) {
    const date = dayOf(start - i * 86_400_000);
    const matches = byDate.get(date) ?? [];
    const error = matches.length ? 'Duplicate dispatchers' : missing;
    week.push(matches.length === 1 ? matches[0] : { date, error, rows: [] });
  }
  return week;
}

// Newest first. Gaps are explicit, never filtered out to get seven green results.
export function review(observations) {
  const scheduled = observations[0].link?.event === 'schedule';
  const nights = scheduled ? calendarWeek(observations) : observations;
  const [current] = nights;
  const count = scheduled ? consecutive(nights) : 0;
  const rows = current.rows.map(row => {
    const prior = nights.map(n => n.rows.find(other => row.id === other.id));
    const states = prior.map((r, i) => nights[i].comparable && !nights[i].error && !r?.overlapUnknown ? r?.state : undefined);
    let streak = 0;
    for (const item of prior.slice(0, count)) {
      if (item?.state !== 'pass' || item.known || !item.advisory || item.job !== row.job) break;
      streak++;
    }
    const unstable = unstableHistory(states) || row.state === 'unstable';
    let label = states[0] ? trend(states) : row.state;
    if (row.overlapUnknown) label = 'failure (overlap unknown)';
    else if (states[0] && prior[1]?.overlapUnknown) label += ' (previous overlap unknown)';
    return { ...row, trend: label, streak, unstable };
  });
  // Setting required on one entry makes its entire matrix job required, including suites marked "after".
  const proposal = [];
  for (const [job, together] of Map.groupBy(rows, row => row.job)) {
    if (together.every(row => row.streak === DAYS) && together.some(row => row.id === job)) {
      proposal.push({ id: job, required: true, affectedSuites: together.map(row => row.id) });
    }
  }
  const fixes = FIXES.map(id => {
    const row = rows.find(r => r.id === id);
    const passed = !current.error && current.clean && row?.state === 'pass' && !row.known;
    return { id, verdict: passed ? 'PASS' : 'INVESTIGATE' };
  });
  const pass = fixes.every(f => f.verdict === 'PASS') && rows.every(row => row.state === 'pass');
  return { current: { ...current, rows }, previous: nights.slice(1), fixes, proposal, verdict: pass ? 'PASS' : 'INVESTIGATE' };
}

const linkRun = id => `[${id}](https://github.com/${REPOSITORY}/actions/runs/${id})`;

export function markdown({ current, previous, fixes, proposal, verdict }) {
  const { rows } = current;
  const lines = [
    `## Network review — ${verdict}`, '',
    `${rows.filter(row => row.state === 'pass').length}/${rows.length} passed, including advisory suites. Only a complete first attempt can support the two fixes.`, '',
    ...fixes.map(f => `- **${f.verdict}** · \`${f.id}\``), '',
    '| UTC date | Dispatcher | Network run / attempt | Commit | Run result |',
    '|---|---|---|---|---|',
  ];
  for (const run of [current, ...previous]) {
    const parent = run.link ? `${linkRun(run.link.parent)} / ${run.link.attempt}` : '—';
    lines.push(`| ${run.link?.date ?? run.date ?? '—'} | ${parent} | ${run.id ? linkRun(run.id) : '—'} / ${run.attempt ?? '—'} | ${run.commit ?? '—'} | ${run.error ?? run.conclusion}${run.complete ? '' : ' (incomplete)'} |`);
  }
  lines.push('', '| Suite | Result | Run policy | Clean nights |', '|---|---|---|---|');
  for (const row of rows.filter(r => r.trend !== 'pass' || r.unstable || r.known || FIXES.includes(r.id))) {
    lines.push(`| \`${row.id}\` | ${row.trend}${row.unstable && row.trend !== 'unstable' ? ' (unstable)' : ''}${row.known ? ' (known fault listed)' : ''} | ${row.advisory ? 'advisory' : 'required'} | ${current.link && row.advisory ? row.streak : '—'} |`);
  }
  if (current.link?.conclusion && current.link.conclusion !== 'success') lines.push('', 'The scheduled dispatcher failed. Check its wait step and child result.');
  if (current.attempt > 1 || current.link?.attempt > 1) lines.push('', 'This rerun can hide an earlier failure. Inspect all attempts.');
  if (current.link) lines.push('', `**${proposal.length} jobs ready for review** after seven consecutive clean nights. See the proposal in the network review artifact. No gates changed.`);
  if (current.link && (previous.length < DAYS - 1 || previous.some(run => run.error))) {
    lines.push('', 'Fewer than seven nights of usable history are available.');
  }
  lines.push('', 'Investigate failures in the linked run and its masked logs. Keep the serial devnet, upgrade and release checks.', '');
  return lines.join('\n');
}
