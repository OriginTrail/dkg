import { COVERAGE_JOBS } from '../lib/ci-lanes.mjs';
import { CoverageShortfall } from './check-coverage.mjs';

// Work on fixed job IDs, not the full JSON from 'needs' (which includes job outputs).
// A rerun may cover only a subset of jobs. The existing receipt validator still
// decides whether the complete set of reports can be used.
export function describeCoverageFailure(error, { needs, name, base } = {}) {
  const blocked = Object.keys(COVERAGE_JOBS)
    .filter(job => ['failure', 'cancelled'].includes(needs?.[job]?.result));
  if (blocked.length) {
    return {
      title: 'Coverage blocked by upstream jobs',
      details: blocked.map(job => `${job} (${needs[job].result})`).join(', '),
      action: 'Check the failed jobs and their test summaries first. Coverage could not be verified.',
    };
  }
  if (error instanceof CoverageShortfall && /^[a-z][a-z0-9-]*$/.test(name ?? '')) {
    const command = `node scripts/ci/coverage-preflight.mjs ${name}`;
    return {
      title: `Coverage below threshold for ${name}`,
      details: error.message,
      uncovered: error.uncovered,
      action: 'Start from the tested revision with dependencies and package prerequisites built. Run from the repository root.',
      command: /^[0-9a-f]{40}$/.test(base ?? '') ? command + ' ' + base : command,
    };
  }
  return {
    title: 'Coverage evidence incomplete or invalid',
    details: error.message,
    action: 'Check the selected shards, source revision, receipts and coverage reports before retrying.',
  };
}

const clean = value => String(value).replace(/[\p{Cc}\p{Cf}]/gu, ' ').slice(0, 1600);
const escape = text => clean(text).replaceAll('%', '%25');
export function presentCoverageFailure(failure) {
  const { title, details, action, command, uncovered = [] } = failure;
  const annotations = [`::error title=${title}::${escape(details)}`];
  for (const location of uncovered.slice(0, 8)) {
    const match = /^(packages\/[a-z0-9-]+\/[a-zA-Z0-9._/-]+):([1-9]\d*)$/.exec(location);
    if (!match || match[1].split('/').includes('..')) continue;
    annotations.push(`::error file=${match[1]},line=${match[2]}::Changed executable line has no test coverage`);
  }
  const safe = clean(details).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  const lines = [`### ${title}`, '', `<pre>${safe}</pre>`, '', action, ''];
  if (command) lines.push('~~~sh', command, '~~~', '');
  return { annotations, summary: lines.join('\n') + '\n' };
}
