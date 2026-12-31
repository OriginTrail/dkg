# Diagnosing CI failures

Open the failed Vitest job first. Its annotation and job summary identify the first
failed case in the JUnit report, including the assertion and the property seed and
path when available. Review the replay command before using it. Run it from the
repository root on the tested revision, with the job's Node version, dependencies,
builds and local services. If the report was missing or malformed, start with the
job logs. If multiple cases in the report could match the same title filter,
the command runs the file without applying the property seed and path. Use the
reported values only after identifying the failing case.

The coverage job collects up to 12 reports in attempt and report-time order. A
rerun can replace the regular test and coverage artifacts while the original
`failure-ATTEMPT-vitest-*` reports remain available for 14 days. The time is
when the runner processed the report. Cases in a JUnit file can finish out of
order. An absent report cannot establish a pass.

## Resolve the coverage result

- **Blocked by upstream jobs** means at least one expected job failed or was
  cancelled. Inspect that job before changing tests for coverage.
- **Incomplete or invalid evidence** means the verifier could not establish
  coverage. Check the selected shards, revision, source and receipts.
- **Below threshold** means coverage was measured. Open the annotated changed
  lines or inspect the package floor, add missing tests, then rerun coverage.

All three still fail CI. Diagnostic files never satisfy coverage or release checks.

A successful verification replaces the run's `verified-package-coverage` artifact.
A failed retry can leave the previous successful upload available. Check `runId`
and `attempt` in `coverage-results.json` and use the current coverage job's
result for the verdict.

## Check one package before pushing

With the workspace installed and prerequisites built, pass a package directory
name and the exact base from the coverage summary. For PRs the base is the first
parent of the tested merge commit. For a merge group use the recorded base SHA.

```sh
node scripts/ci/coverage-preflight.mjs storage "$BASE_SHA"
```

This runs the package's default Vitest suite with fresh coverage and applies
the same package and changed-line checks as CI. Omitting the base skips the
changed-line check. This local run does not verify the CI shard inventory or
replicate every runner environment.

## Compare with another PR locally

Supply a current run and one or more older runs with retained failure artifacts.
Set `TESTED_SHA` to the full commit printed in the failure summary, which can
differ from the PR head. Set `ATTEMPT` to the attempt you are reviewing.

```sh
current=$(mktemp -d)
history=$(mktemp -d)
gh run download "$RUN" -R OriginTrail/dkg -p 'failure-*-vitest-*' -D "$current"
gh run download "$OLDER_RUN" -R OriginTrail/dkg -p 'failure-*-vitest-*' -D "$history/$OLDER_RUN"
GITHUB_RUN_ID="$RUN" GITHUB_SHA="$TESTED_SHA" GITHUB_RUN_ATTEMPT="$ATTEMPT" \
  node scripts/ci/summarize-failures.mjs "$current" "$history"
```

The comparison checks earlier reports for the same package, file and full test
title on another PR. Reports missing the full-title identifier are displayed
without recurrence claims. Compare assertions before diagnosing a flaky test.
The summary ignores commands in downloaded artifacts. CI reads only the current run.

For a weekly check, sample first attempts, compare run creation time with the
first diagnostic's `failedAt`, and count cancellations after ten minutes. Report
the number of failed runs without diagnostics separately. A green retry should
leave the first failure visible.
