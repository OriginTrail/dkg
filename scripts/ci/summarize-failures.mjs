#!/usr/bin/env node
// Read-only presentation. Failure reports are diagnostic, never execution
// receipts. Do not execute or reproduce commands from downloaded artifacts.
import { appendFileSync, existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { attemptUrl, repositoryUrl, summaryText } from './github-diagnostics.mjs';
import { parseFailureRecord, validRun } from './vitest-failure-record.mjs';

export function readFailures(directory) {
  const reports = [];
  let invalid = 0;
  function visit(dir, depth) {
    if (depth > 6) { invalid++; return; }
    for (const item of readdirSync(dir, { withFileTypes: true })) {
      const file = join(dir, item.name);
      if (item.isDirectory()) { visit(file, depth + 1); continue; }
      if (!item.isFile() || !item.name.endsWith('.failure.json')) continue;
      try {
        if (lstatSync(file).size > 32 * 1024) throw new Error('oversize');
        reports.push(parseFailureRecord(JSON.parse(readFileSync(file, 'utf8'))));
      } catch {
        invalid++;
      }
    }
  }
  if (existsSync(directory)) visit(directory, 0);
  else invalid++;
  return { reports, invalid };
}

const safe = text => summaryText(text.slice(0, 360));

function earlierFailingPrs(row, history) {
  // Older records without full-title identity remain available for display.
  if (!history || !row.pr || !row.file || !row.test || !row.titleId) return [];
  const prs = new Set();
  for (const other of history.reports) {
    if (other.lane === row.lane && other.file === row.file && other.titleId === row.titleId
      && other.test === row.test && other.pr && other.pr !== row.pr && other.runId !== row.runId
      && Date.parse(other.failedAt) < Date.parse(row.failedAt)) prs.add(other.pr);
  }
  return [...prs];
}

export function failureSummary({ reports, invalid }, { runId, commit, attempt, history, repository }) {
  if (!validRun({ runId, commit, attempt })) throw new Error('Expected run ID, full commit and attempt');
  const selected = reports.filter(row => row.runId === runId && row.commit === commit && row.attempt <= attempt)
    .sort((a, b) => a.attempt - b.attempt || Date.parse(a.failedAt) - Date.parse(b.failedAt));
  const ignored = invalid + reports.length - selected.length;
  const lines = ['### Reported Vitest failures', '',
    `Run ${runId} · attempt ${attempt} · \`${commit}\``, '',
    'Ordered by attempt and report time. Open the failing job for the replay command.', ''];
  if (ignored) lines.push(`Ignored ${ignored} invalid or unrelated reports.`, '');
  if (attempt > 1 && !selected.some(row => row.attempt === 1)) lines.push('First-attempt evidence is unavailable.', '');
  if (!selected.some(row => row.attempt === attempt)) lines.push('No test failure report for this attempt. Check the job results.', '');
  if (history) lines.push(`Compared ${history.reports.length} historical reports. Ignored ${history.invalid} invalid reports.`, '');
  for (const row of selected.slice(0, 12)) {
    const ref = attemptUrl(repository, runId, row.attempt);
    const name = [row.lane, row.file, row.test].filter(Boolean).join(' / ');
    const replay = row.seed !== null
      ? '\n' + safe(`seed ${row.seed}, path ${row.path}`) : '';
    lines.push(`[Attempt ${row.attempt}](${ref}) · ${row.attempt === attempt ? 'current' : 'earlier'}`,
      `<pre>${safe(name)}\n${safe(row.message)}${replay}</pre>`, '');
    const others = earlierFailingPrs(row, history);
    if (others.length) lines.push('Same test also failed in the supplied history on ' +
      others.slice(0, 8).map(pr => `[#${pr}](${repositoryUrl(repository)}/pull/${pr})`).join(', ') +
      '. Check the cause before retrying.', '');
  }
  if (selected.length > 12) lines.push(`See the artifacts for ${selected.length - 12} more reports.`, '');
  return lines.join('\n') + '\n';
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const [directory, historyDir, ...extra] = process.argv.slice(2);
  if (!directory || extra.length) throw new Error('Usage: summarize-failures.mjs DIRECTORY [HISTORY_DIRECTORY]');
  const summary = failureSummary(readFailures(directory), {
    repository: process.env.GITHUB_REPOSITORY,
    runId: process.env.GITHUB_RUN_ID,
    commit: process.env.GITHUB_SHA,
    attempt: Number(process.env.GITHUB_RUN_ATTEMPT),
    history: historyDir && readFailures(historyDir),
  });
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
  else process.stdout.write(summary);
}
