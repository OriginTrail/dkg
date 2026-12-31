import fs from 'node:fs';
import { annotationData, attemptUrl, summaryText } from './github-diagnostics.mjs';
import { packageVitest } from './package-vitest.mjs';
import { fieldText, positiveInteger, propertyReplay, safeFile, testTitleId, validRunId, validSha } from './vitest-failure-record.mjs';

function focusedPattern(file, test, originalTitle, fileTitles) {
  // Never run a truncated pattern or a property path against a whole suite.
  if (!file || !test || test === file || test !== originalTitle) return null;
  // Vitest matches the space-joined hierarchy. JUnit uses " > " between
  // titles, but comparisons in a literal title can also contain it.
  // Both "x > y" and "x y" can match this filter. If another case in the
  // report could match, keep the seed for inspection but only replay the file.
  const flatten = name => name.replace(/ >(?= )/g, '');
  if (fileTitles) {
    const wanted = flatten(test);
    let found = false;
    for (const name of fileTitles) {
      if (typeof name !== 'string') return null;
      if (flatten(name) !== wanted) continue;
      if (found) return null;
      found = true;
    }
    if (!found) return null;
  }
  const pattern = test.split(' > ').map(title => title.replace(/[^a-zA-Z0-9 _-]/g,
    ch => '\\u' + ch.charCodeAt(0).toString(16).padStart(4, '0'))).join(' (?:> )?');
  return '^' + pattern + '$';
}

function replay(invocation, { file, seed, path }, pattern, env) {
  const parts = [];
  if (pattern && seed !== null) {
    parts.push('DKG_PROPERTY_SEED=' + seed, 'DKG_PROPERTY_PATH=' + path);
    const runs = positiveInteger(env.DKG_PROPERTY_RUNS);
    if (runs && runs <= 100000) parts.push('DKG_PROPERTY_RUNS=' + runs);
  }
  if (!file && /^[a-z][a-z0-9-]{0,60}$/.test(env.GITHUB_JOB) && /^\d{1,3}$/.test(env.DKG_CI_ROW)) {
    return 'node scripts/ci/run-vitest-lanes.mjs --job ' + env.GITHUB_JOB + ' --row ' + env.DKG_CI_ROW;
  }
  // Replay is a POSIX shell command, even when collected on Windows.
  const { command, args } = packageVitest('packages/' + invocation.laneName, { platform: 'linux' });
  parts.push(command, ...args);
  if (safeFile(invocation.config)) parts.push('--config', invocation.config);
  if (file) parts.push(file);
  if (pattern) parts.push("-t '" + pattern + "'");
  return parts.join(' ');
}

export function vitestFailure(invocation, failure, fallback, env = process.env) {
  const { body = '', message = '' } = failure ?? {};
  const assertion = body.match(/\bAssertionError:[^\r\n]+/)?.[0];
  const property = /\{\s*seed:\s*(-?\d{1,10}),\s*path:\s*"([\d:]{1,160})"\s*[,}]/.exec(message + '\n' + body);
  const pr = /^refs\/pull\/([1-9]\d*)\/merge$/.exec(env.GITHUB_REF ?? '');
  const diagnostic = {
    lane: invocation.laneName, shard: invocation.shard ?? '0',
    runId: validRunId(env.GITHUB_RUN_ID) ? env.GITHUB_RUN_ID : null,
    attempt: positiveInteger(env.GITHUB_RUN_ATTEMPT) ?? 1,
    commit: validSha(env.GITHUB_SHA) ? env.GITHUB_SHA : null,
    pr: positiveInteger(pr?.[1]), failedAt: new Date().toISOString(),
    file: safeFile(failure?.file) ? failure.file : null,
    test: fieldText(failure?.test) || null, titleId: testTitleId(failure?.test),
    message: fieldText(assertion || (message || body.trim()).split(/\r?\n|Counterexample:/)[0]) || fallback,
    ...propertyReplay(Number(property?.[1]), property?.[2]),
  };
  const pattern = focusedPattern(diagnostic.file, diagnostic.test, failure?.test, failure?.fileTitles);
  return { ...diagnostic, command: replay(invocation, diagnostic, pattern, env) };
}

export function reportVitestFailure(diagnostic, outputPath, env = process.env) {
  const { lane, shard, test, file, message, seed, path, command, runId, attempt } = diagnostic;
  const title = 'Vitest ' + lane + (shard === '0' ? '' : ' shard ' + shard) + ' · attempt ' + attempt;
  const details = [file, test, message, seed === null ? null : 'seed ' + seed + ', path ' + path].filter(Boolean);
  const link = runId ? ' [Run ' + runId + '](' + attemptUrl(env.GITHUB_REPOSITORY, runId, attempt) + ')' : '';
  if (env.GITHUB_ACTIONS === 'true') {
    const target = file ? ',file=packages/' + lane + '/' + file : '';
    console.log('::error title=' + title + target + '::' + annotationData(details.join(' · ')));
  }
  fs.writeFileSync(outputPath, JSON.stringify(diagnostic) + '\n', { flag: 'wx' });
  if (env.GITHUB_STEP_SUMMARY) {
    const escaped = details.map(summaryText).join('\n');
    fs.appendFileSync(env.GITHUB_STEP_SUMMARY, ['### ' + title + link, '', '<pre>' + escaped + '</pre>', '',
      'Replay from the repository root', '', '~~~sh', command, '~~~', '', ''].join('\n'));
  }
}
