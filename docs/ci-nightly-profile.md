# Primary CI nightly-equivalent profile

## Nightly target and results

The primary nightly target is **`testnet-canary`**, our development branch.
`nightly-ci.yml` runs at **02:23 UTC daily** on the default branch and dispatches
`ci.yml` at `testnet-canary` with `profile=nightly-equivalent`. GitHub only starts
cron schedules from the default branch; the dispatch gives the test run the
canary workflow, ref and commit together. GitHub may delay the scheduled start.
The ordinary `main` and `testnet-canary` push, PR and merge-queue checks remain
unchanged, as do release workflows.

Open **Actions → Nightly CI (testnet-canary)** and follow the run link in its
summary. The dispatcher waits for that specific CI run and fails when it fails
or is cancelled. The linked **CI → CI gate** is the full test verdict; its
artifacts contain the tested canary commit, browser reports and property receipts.
The child appears as a `workflow_dispatch` run on `testnet-canary`, rather than
as a `schedule` run on `main`. To start the same canary campaign manually, use
**Run workflow** on the dispatcher or the command below with `testnet-canary`.

The dispatcher sends one POST. It polls the returned run ID every minute.
Transport errors, HTTP 404, 408, 429 and 5xx responses get up to five consecutive
retries (5, 10, 20, 40 and 60 seconds, with 60 seconds for a 429). A valid read
resets this budget. Only a completed, successful child passes. If polling fails,
follow the original run link before considering another dispatch.

## Devnet suites

The nightly profile also calls the workflow
[Network tests](../.github/workflows/network-tests.yml) with the word `night`. It
builds the same commit once more and then runs every suite of
[`devnet/suites.json`](../devnet/suites.json), up to 15 at the same time, on fresh
six-node networks. Only the short regression scripts and the two halves of one test
share a network. The recovery harnesses of RFC-64 run there,
too; they start their own nodes.

A suite marked `"required": true` turns the nightly red when it fails or leaves no
result. All others are advisory: they show as failed and print a warning, but the
run stays green. The job **Table of all suites** lists every suite with its result,
its time and the stores of its network. The `CI gate` doesn't include these suites,
so look at that table as well. The required suites start first. A step that reaches its
time limit fails its job, which only warns for an advisory suite; the job's own limit is
longer than all of its steps, because GitHub cancels a job there and the run with it. How to read it, and how to start the workflow by
hand, is in [`scripts/lib/qa/README.md`](../scripts/lib/qa/README.md#side-by-side-on-githubs-machines).
PRs, protected pushes, merge groups and standard dispatches skip the suites.

### Review nightly network health

Open the scheduled dispatcher's **Network results and seven-night history** summary.
It shows changes from the previous UTC date, including advisory failures on a green
build, and links to the exact child commit and run attempt. Two changes in pass/fail
outcome in one uninterrupted stretch of the last seven UTC dates flag a suite as unstable.
Missing dates, retries and partial runs interrupt comparisons. This is a signal to investigate, not a
diagnosis. A skipped suite, missing result, unexercised case, unexpected store, wrong
commit or incomplete attempt cannot count as a clean pass. For one-graph promotion a
missing overlap on the deciding check emits `NOT RUN`. The suite remains red and
the table records the unexercised check in `notRun`. Older reports lack
`tracksPromotionOverlap`. A numeric failure there stays red, but cannot establish
a recovery, repeat failure or change in stability for this suite.

The dispatcher's blocking wait still determines the nightly verdict. A second job with
read-only permissions runs even when that wait fails. The `network-review` artifact
(retained 14 days) contains the following files.

- `nightly-child.json` binds this scheduled parent and attempt to the child ID from
  the dispatch API. Although all children use `workflow_dispatch`, only scheduled
  parents on main supply a night. There is no backfill from older unrelated runs.
- `network-review.json` includes all suite results, recent history, and per-suite
  streaks. Missing or unreadable history breaks a streak. In the first week after
  rollout, older runs without a dispatch record show as gaps.
- `network-proposal.json` lists jobs ready for review against the tested canary SHA.
  Each proposed entry needs seven consecutive UTC dates with distinct successful
  first-attempt scheduled dispatches and children, complete matching tables and
  a pass for that suite on every night with no known fault. Another advisory test
  can fail without disqualifying a clean suite. A shared job needs all its suites to
  qualify. Any missing, partial or retried night breaks eligibility.

Review the proposal before setting `"required": true` on the matching job leader in
`devnet/suites.json` through a PR. Check the listed affected suites and update the
explicit required-suite expectation in `scripts/lib/__tests__/network-tests.test.mjs`.
The report never edits the manifest, pushes changes or grants permission to release.
A failed report cannot override a failed child. Inspect the original table if the
review artifact or its summary is incomplete.

### Check the candidate network evidence

Run the following from a trusted DKG checkout with Node 22+, `unzip` and an authenticated
`gh` with read access to Actions and contents. Use a completed full `ci.yml` nightly
profile or `network-tests.yml` run with `suites=all`, one copy of each suite and no
additional serial job. Supply the expected full release commit and the GitHub **child**
run ID. Optionally append a previous full run ID to compare outcomes. A complete
first attempt with suite failures is a valid baseline. A partial or retried
baseline stops comparison with exit 2.

```sh
node scripts/ci/review-network.mjs candidate "$CANDIDATE_SHA" "$RUN_ID" "$PREVIOUS_RUN_ID"
```

This downloads the run metadata, its manifest, root `package.json` and the small
network table archive. The command check reads both files at the tested SHA and
rejects filters in either the suite arguments or the root test script. Each
request has a 20-second limit and a 2 MiB cap. A partial
selection or a retry cannot prove the fixes. Keep the Markdown output with the release
notes. Exit 0 means the entire network review passed. Exit 1 requires investigation of
the recorded observations. Exit 2 indicates unavailable or invalid evidence or arguments.

Before claiming the fixes, look for **PASS** on both `answers-expired-shares` and
`rfc38-member-from-member`. The first checks catalog-only arrival, expiration across
stores and preservation of published assets. The second checks all seven triples on
the returning member with the curator offline. On **INVESTIGATE**, record the run and
attempt, issue and owner, inspect the masked logs and obtain new evidence on the
candidate. This review is advisory. Keep the separate serial devnet, upgrade,
accumulated-state and release-evidence checks.

### Giving a suite a place

`pnpm test:devnet:manifest` runs in every PR. It fails for a suite, a devnet script
or a recovery harness that nothing starts, and for a program in a folder of `devnet/`
(`.mjs`, `.js`, `.cjs` or `.sh`) that a root script or a guide in its folder names, or
that begins with `#!`. To give it a place in `devnet/suites.json`:

- Add an entry to `networkExtras`, with its usual time in `minutes`. The time limit
  follows from it: twice that, plus 15 minutes, for all suites of a job together, and
  three times that, at least ten minutes, for the suite in `devnet-comprehensive.sh`.
- Settings that the network has to start with go into `network`, those of the suite
  itself into `env`. Use `after` only for a suite that reads what another one left, or
  that is too short for a network of its own.
- Start without `required`. Add it once the suite has passed for a week of nights.
- A script that can't test anything in its environment ends with exit code 3 and has
  `"exit3": "SKIPPED"` in its entry. The table then says SKIPPED, and doesn't count
  it as passed.
- A suite that is red because of a product fault that isn't corrected yet can say so:
  `"known": { "what": "<one sentence>", "issue": 1234 }`, with `null` while there is no
  issue. The table then tells it apart from a new failure, and says when the note can
  go. The suite still counts as failed. Use it only when the fault is most of what the
  suite tests: in a suite that covers much more, the note would hide new failures.
- What the workflow can't or shouldn't start goes into `elsewhere`, with the reason.

Scheduled polling changes activate when `nightly-ci.yml` reaches `main`.
Manually running the dispatcher from a candidate branch still targets
`testnet-canary`. Use the command below to test the candidate's own CI jobs.

### All test files on Blazegraph

The profile also runs all test files of the store-using packages with Blazegraph in place of the
built-in store, on up to 20 machines
([Tests on Blazegraph](../.github/workflows/blazegraph-tests.yml)). It only warns. Its page lists the
cases that are red there and aren't on the list of known ones. How to read it is in
[`scripts/lib/qa/README.md`](../scripts/lib/qa/README.md#all-test-files-on-blazegraph).

## Candidate validation

Run the full primary workflow at a chosen candidate ref:

```sh
gh workflow run ci.yml --repo OriginTrail/dkg --ref <candidate-ref> \
  -f profile=nightly-equivalent -f seed=13064
gh run list --repo OriginTrail/dkg --workflow ci.yml --event workflow_dispatch
```

The ref selects the workflow **and** every candidate checkout. There is no second
checkout/ref input. Check the full `subject` in the plan log and
`nightly-profile-summary` artifact against the intended commit. Seed is optional;
nightly runs default to the recorded workflow run number. Overrides accept signed
32-bit decimal integers, including zero. Unknown profiles and malformed seeds fail
planning. Ordinary PR/push/merge-group and standard dispatch retain 100 trials,
seed 640905, and their existing lane selection and browser coverage.

The scheduled dispatcher and manual `nightly-equivalent` dispatch select the immutable controller's
full plan, four-node managed-local Playwright suite, and 1,000 property trials.
Managed-local means that the seven Playwright shards also run the folder
`packages/node-ui/e2e/specs/devnet-local`. The verdict fails when no shard ran one of
its files, or when a test in it was skipped.
Their setup, assertions, deadlines and aggregate requirements are identical.
An ordinary run cannot cancel this campaign. Another campaign on the same ref
supersedes it; cancellation remains enabled for ordinary PRs.

`scripts/ci/resolve-ci-profile.mjs` is the sole execution-settings resolver. It
runs **after** the trusted planner has finalized lane selection. Its profile record
is converted to runner environment variables by `scripts/ci/apply-ci-profile.mjs`
only for test and coverage consumers; build and aggregate jobs do not receive
unused execution settings. The existing
resolver also validates resolved records for both runner setup and evidence
verification, including the run identity and canonical profile settings. Campaign
completion is checked against that validated trial budget. The
planner/aggregate controller stays pinned to reviewed protected commit
`TRUSTED_CI_CONTROLLER_SHA` (set in `scripts/lib/__tests__/ci-plan-fixtures.mjs`);
this change does not rotate it. The existing `CI gate` requires both coverage and the
execution-profile verdict, then always runs the trusted aggregate so one missing
verdict does not suppress other failures. No protected controller activation is
needed for this workflow wiring. Scheduled execution starts using it when the
change reaches the default branch; dispatch can validate the candidate first.

## Evidence and diagnosis

Download `nightly-profile-summary`, `node-ui-playwright-report-*-of-7`,
`lift-campaign-*-of-4`, and the existing Vitest reports. The compact summary records
the commit, profile, seed, requested/completed trials, runtime metadata, durations,
timestamps, test identities, attempts, job outcomes, and artifact names. A running
campaign receipt is incomplete evidence, even when its last recorded count is
close to 1,000. A timeout, skipped required scenario, missing shard, zero discovery,
or failed campaign blocks the profile. All errors are retained together.

The October 23 UI trace showed a successful API pipeline followed by a request to
open **Agent Registry**. The fixture selected the first daemon graph, whereas
`fetchContextGraphs` deliberately filters `isSystem` graphs from the sidebar.
The API's system-first ordering therefore cannot identify the user graph for this
scenario. The fixture must select the seeded `devnet-test` ID explicitly, verify
its readiness, and fail if it is missing. Do not expose system graphs in the UI or
weaken the real publish/refresh assertions to accommodate the fixture.

The historical publisher seed is **13064**. The October 23 report records a
30,000 ms Vitest deadline, not a fast-check counterexample; no shrinking path was
reported. Inspect `failureReason` alongside the counterexample/path: an assertion
identifies an invariant failure, a per-example timeout identifies a stuck or slow
operation, and an interrupted/unfinished receipt identifies budget or process
failure. A timeout can also retain a counterexample; its presence alone does not
classify the failure.
Keep the original generated command domain, independent real stores, legal/illegal
transition oracle and `finally` cleanup when investigating either.

The scaling defect was one enabled `AsyncLocalStorage` per publisher instance,
including every generated restart. Node 22 propagates all enabled stores on each
promise, so settled publishers kept adding overhead. Journal completion now uses
one shared context resource with per-instance ownership. Regression tests bound
resource allocation and preserve nested/concurrent drain behavior. The campaign
retains its original 30-second limit and yields between independent trials so
deadline and cancellation timers can run.

For focused reproduction in an isolated checkout with dependencies and package
outputs built (Node 22), use unused loopback ports:

```sh
CI=1 PW_DEVNET_LOCAL=1 HARDHAT_PORT=28545 DEVNET_OXIGRAPH_BASE=37900 \
PLAYWRIGHT_DEVNET_API_PORT_BASE=29201 PLAYWRIGHT_DEVNET_LIBP2P_PORT_BASE=30001 \
pnpm --filter @origintrail-official/dkg-node-ui exec playwright test \
  e2e/specs/devnet-local/wm-swm-vm-lifecycle.devnet.spec.ts --retries=0 --trace=on

DKG_PROPERTY_SEED=13064 DKG_PROPERTY_RUNS=1000 \
pnpm --filter @origintrail-official/dkg-publisher exec vitest run \
  test/lift-lifecycle.property.test.ts
```

Three clean focused UI runs and three property seeds are implementation evidence;
they do not replace a complete hosted nightly-equivalent run with a passing
`CI gate`. Three green scheduled canary campaigns after promotion of the dispatcher
are a subsequent rollout check.
Do not operate shared nodes, lower StorageACK quorum, alter coverage floors, or
change branch protection to obtain a pass.
