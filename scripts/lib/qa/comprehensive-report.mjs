import { readFileSync, writeFileSync, renameSync } from 'node:fs';
import { summarizeComprehensive } from './comprehensive-result.mjs';
import { basename, dirname, join } from 'node:path';
// How many warnings of one suite REPORT.md quotes; all of them are in warnings/<suite>.txt.
const QUOTED_WARNINGS = 20;
const [file, start, end, branch, commit, partial, interrupted, phase, filters] = process.argv.slice(2);
function warningsOf(id) {
  try { return readFileSync(join(dirname(file), 'warnings', `${id}.txt`), 'utf8').split('\n').filter(Boolean); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
}
// How many different lines say NOT RUN. A line can be in the suite's own log and in the one of a part.
const notRunIn = warnings => new Set(warnings.map(line => line.replace(/^[^:]*:/, '').trim()).filter(line => /(?<![A-Za-z0-9_])NOT RUN(?![A-Za-z0-9_])/.test(line))).size;
const input = readFileSync(0, 'utf8').replace(/\n+$/, '');
const suites = input ? input.split('\n').map(line => {
  const [id, group, result, elapsed, log, command, note] = line.split('\t');
  const warnings = warningsOf(id);
  return { id, group, result, elapsedSeconds: Number(elapsed), log: log ?? '', command: command ?? '', note: note ?? '', notRun: notRunIn(warnings), warnings };
}) : [];
const result = summarizeComprehensive(suites, { partial: partial === '1', interrupted: interrupted === '1' });
// They don't change the outcome, but a pass with some of them is no full one.
const withPartsNotRun = suites.filter(s => s.notRun > 0).map(s => `${s.id} (${s.notRun})`);
const report = {
  startedAt: new Date(Number(start) * 1000).toISOString(),
  endedAt: phase === 'complete' ? new Date(Number(end) * 1000).toISOString() : null,
  wallSeconds: Number(end) - Number(start), branch, commit,
  ...result, partsNotRun: withPartsNotRun.length, phase, filters: filters ? filters.split(',') : [], suites,
};
writeFileSync(`${file}.tmp`, JSON.stringify(report, null, 2) + '\n');
renameSync(`${file}.tmp`, file);
if (phase === 'complete') {
  const lines = ['# Comprehensive devnet test report', '',
    `- **Started**: ${report.startedAt}`, `- **Ended**: ${report.endedAt}`,
    `- **Wall**: ${report.wallSeconds}s`, `- **Branch**: ${branch} @ ${commit}`,
    `- **Outcome**: ${result.outcome}`, `- **Selection outcome**: ${result.selectionOutcome}`,
    `- **Suites with parts not run**: ${withPartsNotRun.join(', ') || '(none)'}`,
    `- **Partial**: ${result.partial}`, `- **Interrupted**: ${result.interrupted}`,
    `- **Filters**: ${report.filters.join(', ') || '(none)'}`, '', '## Summary', '',
    '| | count |', '|---|---|',
    ...Object.entries(result.totals).map(([key, value]) => `| ${key.toUpperCase()} | ${value} |`),
    '', '## Suites', '', '| id | group | result | elapsed | not run | warnings | note | log |', '|---|---|---|---:|---:|---:|---|---|',
    ...suites.map(s => `| \`${s.id}\` | ${s.group} | ${s.result} | ${s.elapsedSeconds}s | ${s.notRun} | ${s.warnings.length} | ${s.note} | \`${basename(s.log)}\` |`), '',
  ];
  const warned = suites.filter(s => s.warnings.length > 0);
  lines.push('## Warnings and checks not run', '', ...(warned.length ? [] : ['(none)', '']));
  for (const { id, warnings } of warned) {
    const more = warnings.length - QUOTED_WARNINGS;
    lines.push(`### ${id}: ${warnings.length}`, '', '```', ...warnings.slice(0, QUOTED_WARNINGS).map(line => line.slice(0, 300)),
      ...(more > 0 ? [`(${more} more in warnings/${id}.txt)`] : []), '```', '');
  }
  // A skipped suite says in its log why it did not run.
  for (const suite of suites.filter(s => s.result.startsWith('FAIL:') || s.result === 'SKIPPED')) {
    let tail;
    try { tail = readFileSync(suite.log, 'utf8').trimEnd().split('\n').slice(-25).join('\n'); }
    catch { tail = '(no log)'; }
    lines.push(`### ${suite.id}`, '', '```', tail, '```', '');
  }
  const markdown = join(dirname(file), 'REPORT.md');
  writeFileSync(`${markdown}.tmp`, lines.join('\n'));
  renameSync(`${markdown}.tmp`, markdown);
  console.log(`FINISHED — ${report.wallSeconds}s wall; outcome=${result.outcome}, selection=${result.selectionOutcome}`);
  console.log(Object.entries(result.totals).map(([key, value]) => `${key.toUpperCase()}=${value}`).join(' '));
  if (withPartsNotRun.length) console.log(`PARTS NOT RUN in ${withPartsNotRun.join(', ')}: a pass there is no full one`);
}
// Explicit adapter to legacy orchestrator exit semantics. Filtered exploratory
// runs may succeed for their selection, but never certify complete success.
process.exitCode = phase === 'plan' || result.selectionOutcome === 'PASS' ? 0 : 1;
