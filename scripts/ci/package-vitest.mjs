// Collect all measurements even below the package floor. checkPackageCoverage
// enforces the policy after a successful run (and shard merging in CI).
const VITEST_COVERAGE_ARGS = [
  '--coverage', '--coverage.thresholds.lines=0', '--coverage.thresholds.functions=0',
  '--coverage.thresholds.branches=0', '--coverage.thresholds.statements=0',
];

// Keep CI reporters and replay quoting outside the common argument list.
export function packageVitest(directory, { testArguments = [], coverage = false, platform = process.platform } = {}) {
  return {
    command: platform === 'win32' ? 'pnpm.cmd' : 'pnpm',
    args: ['--dir', directory, 'exec', 'vitest', 'run', ...testArguments, ...(coverage ? VITEST_COVERAGE_ARGS : [])],
  };
}
