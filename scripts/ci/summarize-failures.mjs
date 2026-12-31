#!/usr/bin/env node
// Read-only presentation. Failure reports are diagnostic, never execution
// receipts. Do not execute or reproduce commands from downloaded artifacts.
import { appendFileSync, existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { PACKAGE_SHARD_COUNTS } from '../lib/ci-lanes.mjs';

const validRun = value => typeof value === 'string' && /^[1-9]\d{0,15}$/.test(value);
const number = value => Number.isSafeInteger(value) && value > 0;
const validSha = value => typeof value === 'string' && /^[0-9a-f]{40}$/.test(value);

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
        const row = JSON.parse(readFileSync(file, 'utf8'));
        if (!validRun(row.runId) || !validSha(row.commit) || !number(row.attempt)
          || !Number.isFinite(Date.parse(row.failedAt)) || !Object.hasOwn(PACKAGE_SHARD_COUNTS, row.lane)
          || typeof row.message !== 'string' || ![row.file, row.test].every(v => v === null || typeof v === 'string')) {
          throw new Error('invalid diagnostic');
        }
        reports.push(row);
      } catch {
        invalid++;
      }
    }
  }
  if (existsSync(directory)) visit(directory, 0);
  else invalid++;
  return { reports, invalid };
}

function safe(text) {
  return text.replace(/[\p{Cc}\p{Cf}]/gu, ' ').slice(0, 360)
    .replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

export function failureSummary({ reports, invalid }, { runId, commit, attempt, history }) {
  if (!validRun(runId) || !validSha(commit) || !number(attempt)) throw new Error('Expected run ID, full commit and attempt');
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
    const ref = `https://github.com/OriginTrail/dkg/actions/runs/${runId}/attempts/${row.attempt}`;
    const name = [row.lane, row.file, row.test].filter(Boolean).join(' / ');
    const replay = Number.isInteger(row.seed) && /^\d+(?::\d+)*$/.test(row.path ?? '')
      ? '\n' + safe(`seed ${row.seed}, path ${row.path}`) : '';
    lines.push(`[Attempt ${row.attempt}](${ref}) · ${row.attempt === attempt ? 'current' : 'earlier'}`,
      `<pre>${safe(name)}\n${safe(row.message)}${replay}</pre>`, '');
    if (history && number(row.pr) && row.test && row.file) {
      const others = new Set(history.reports.filter(other => other.lane === row.lane
        && other.file === row.file && other.test === row.test && number(other.pr) && other.pr !== row.pr
        && other.runId !== runId && Date.parse(other.failedAt) < Date.parse(row.failedAt)).map(other => other.pr));
      if (others.size) lines.push('Same test also failed in the supplied history on ' +
        [...others].slice(0, 8).map(pr => `[#${pr}](https://github.com/OriginTrail/dkg/pull/${pr})`).join(', ') +
        '. Check the cause before retrying.', '');
    }
  }
  if (selected.length > 12) lines.push(`See the artifacts for ${selected.length - 12} more reports.`, '');
  return lines.join('\n') + '\n';
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const [directory, historyDir, ...extra] = process.argv.slice(2);
  if (!directory || extra.length) throw new Error('Usage: summarize-failures.mjs DIRECTORY [HISTORY_DIRECTORY]');
  const summary = failureSummary(readFailures(directory), {
    runId: process.env.GITHUB_RUN_ID,
    commit: process.env.GITHUB_SHA,
    attempt: Number(process.env.GITHUB_RUN_ATTEMPT),
    history: historyDir && readFailures(historyDir),
  });
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
  else process.stdout.write(summary);
}
