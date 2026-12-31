import { COVERAGE_JOBS } from '../lib/ci-lanes.mjs';
import { annotationData, summaryText } from './github-diagnostics.mjs';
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

export function presentCoverageFailure(failure) {
  const { title, details, action, command, uncovered = [] } = failure;
  const detail = details.slice(0, 1600);
  const annotations = [`::error title=${title}::${annotationData(detail)}`];
  for (const { file, line } of uncovered.slice(0, 8)) {
    if (typeof file !== 'string' || !/^packages\/[a-z0-9-]+\/[a-zA-Z0-9._/-]+$/.test(file)
      || file.split('/').includes('..') || !Number.isSafeInteger(line) || line < 1) continue;
    annotations.push(`::error file=${file},line=${line}::Changed executable line has no test coverage`);
  }
  const lines = [`### ${title}`, '', `<pre>${summaryText(detail)}</pre>`, '', action, ''];
  if (command) lines.push('~~~sh', command, '~~~', '');
  return { annotations, summary: lines.join('\n') + '\n' };
}
