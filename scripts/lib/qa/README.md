# Devnet observations — Workstream 1, first delivery

The base is `origin/main` at `abfd785d3cf4da01147c3dbfea8d62dd0772150a`
(v10.0.20). The checkout remote was verified as OriginTrail/dkg. No applicable
AGENTS.md or CLAUDE.md was found in the checkout or its ancestors. The primary
checkout was clean and left on its existing branch. After fetching, main was
still the audit revision. The sharing and comprehensive scripts were identical
on the newer testnet-canary branch. Pending PR #2800 also changes sharing port
handling and devnet setup; these changes will need integration with that PR.
PR #1571 changes nightly sweep tooling, which this delivery does not edit.

## Observation interface

`parseObservation({transportExit, httpStatus, body, format, mode, binding, settling})`
is pure. `format` is `api` (default) or `sparql`; `mode` is `count`, `rows`, or
`json` or `bindings`. COUNT defaults to binding `cnt`; callers select the actual alias, never
fall back to a different column. Successful values are normalized decimal
**strings**, including values larger than either JS safe integers or Bash
machine integers. JSON numeric cells are not a supported COUNT wire form.

Valid parsed observations carry `outcome`, a stable `reason`, and a `value`;
invalid observations carry no value. Row observations also carry `rows`. `assertObservation(observation, 'eq'|'ge',
expectedDecimalString)` separates valid observation from assertion evaluation
and preserves the validated value and row payload when adding its outcome.
`resultExit` maps PASS/FAIL/INCONCLUSIVE to 0/1/2, and SETTLING to 3. Diagnostics contain no response
body, token, URL, config, or subject values.

`settling` is the poll policy and is off by default. With it, and only for the `api` format, the query route's
documented answer while a member's read authority is unavailable (HTTP 503 whose JSON body carries code
`CONTEXT_GRAPH_READ_AUTHORITY_UNAVAILABLE` and `retryable: true`) is the outcome SETTLING: not evidence, and not
invalid evidence either. It is for a bounded wait that asks again; a wait that ends on it has observed nothing and
must fail its step. Without the policy the same answer is HTTP_ERROR, as for every single observation.

| Stage | Representative reason | Outcome |
| --- | --- | --- |
| curl failed | TRANSPORT_FAILURE | INCONCLUSIVE |
| HTTP not 2xx | HTTP_ERROR | INCONCLUSIVE |
| the documented retryable read-authority 503, under the poll policy only | READ_AUTHORITY_SETTLING | SETTLING |
| API error envelope, including HTTP 200 | API_ERROR | INCONCLUSIVE |
| malformed JSON/result/bindings | MALFORMED_JSON / INVALID_RESULT / INVALID_BINDINGS | INCONCLUSIVE |
| missing COUNT alias | MISSING_BINDING | INCONCLUSIVE |
| zero or multiple COUNT rows | AMBIGUOUS_COUNT_ROWS | INCONCLUSIVE |
| malformed, negative, noninteger or unsupported COUNT term | INVALID_COUNT | INCONCLUSIVE |
| valid parsed observation | VALID_OBSERVATION | PASS |
| valid count violates the assertion | ASSERTION_FAILED | FAIL |

`devnet_capture <curl arguments>` emits `curlExit LF httpStatus LF body`. Capture
always carries the real curl exit; it does not turn an HTTP failure into a JSON
success. `devnet_observe count|rows|json|bindings <binding> api|api-settling|sparql [eq|ge expected]`
consumes that frame. It emits a value only on PASS and uses 0/1/2; `api-settling` is the `api` format under the
poll policy and adds 3. `devnet_query_api_settling` is the poll form of `devnet_query_api`, and
`sharing_wait_for_count` (in `devnet-sharing-helpers.sh`) is the bounded wait built on it. The `json`
mode remains a compatibility adapter to the DKG
`{result:{type:'bindings',bindings}}` shape, including after a successful optional
assertion. `bindings` emits the validated row array for cell inspection.

The direct acquisition interfaces accept query metadata explicitly:

```bash
# base URL, bearer token, SPARQL, expected binding, mode, scope JSON
count=$(devnet_query_api "$api" "$token" "$sparql" cnt count \
  '{"contextGraphId":"fixture","view":"shared-working-memory"}') \
  || devnet_observation_abort

# this checkout's devnet directory, API port selecting its store, SPARQL,
# expected binding, mode, optional assertion
count=$(devnet_storage_query "$DEVNET_DIR" 9202 "$sparql" s rows) \
  || devnet_observation_abort
```

These operations return the requested metric after one validation of the
observation. Raw reads also validate their separate seeded control. They do not
parse curl-like arguments, infer projections from SPARQL, translate metrics into
an API envelope, or reparse invented HTTP frames. Cell readers request
`bindings`; legacy CLI JSON callers can continue to request `json`.

`devnet_observation_abort` is an explicit legacy adapter: it identifies invalid
evidence as INCONCLUSIVE, then exits **1**, preserving existing suite semantics.
Sharing's paired absence operation similarly adapts observations to the legacy
PASS/FAIL counters and abort behavior. Threshold comparisons use BigInt,
avoiding Bash overflow. Node 22 is sufficient; the parser/wrapper do not require
a product build.

## Supported wire forms and sources

- `packages/cli/src/daemon/routes/query.ts`, `normalizePublicApiQueryResult` and
  `/api/query`: `{result:{type:'bindings',bindings:[...]}, phases:{...}}`.
  The explicitly supported earlier API envelope omits `result.type`.
- `packages/query/src/query-engine.ts` and
  `packages/storage/src/adapters/oxigraph.ts`: rows contain canonical term
  strings, formatted by `formatCanonicalRdfTerm` from rdf-utils.
- `packages/storage/src/sparql-json-query-result.ts` and
  `devnet/_bootstrap/harness.ts` binding helpers: SPARQL Results JSON uses
  `head.vars` and `results.bindings` with term objects; historic API cells can
  also contain these objects. The new parser does not reuse `lexical()` or
  permissive `sparql_count` functions that strip prefixes without validating
  the complete COUNT term.
- The COUNT parser recognizes the narrow integer subset of the canonical RDF
  grammar: bare decimal strings, canonical `"digits"^^<XSD integer datatype>`
  strings, and typed literal objects. It validates XSD integer subtype ranges
  and preserves precision with BigInt. Language strings, xsd:string, decimal,
  double, arbitrary digit-containing strings, and escaped/non-integer lexical
  forms are rejected. It is not a second general-purpose RDF parser.

Sanitized representative fixtures are in
`../__tests__/fixtures/query-observation/`: canonical zero, a large integer,
SPARQL typed positive, and a scoped-query API error. They are constructed from
the source wire contracts, not presented as captured live-node receipts.

## Claims and authorized observations

Sharing queries about actual named assertion graphs or `_meta` storage use the
node's configured raw HTTP store. The resolver accepts only a devnet directory
directly inside this checkout, a matching API port, loopback RPC/endpoint, and
chain ID `evm:31337`. Supported stores are managed oxigraph-server, sparql-http,
and Blazegraph. Embedded Oxigraph has no safe live HTTP observation and is
INCONCLUSIVE; its data is never opened or rewritten by this helper.

Every raw read first queries seeded devnet triples as a positive control.
The first isolation check also proves the owner actually has the assertion
graphs. The smoke exposed that current WM data uses numeric `_working_memory`
graphs; graph isolation queries now cover that family and the supported legacy
`/assertion/` family from `DKGPublisher.wmGraphUri`. A graph-name substring
`doc-alpha` cannot identify numeric graphs, so that check observes physical WM
absence in both families for the same CG, with an owner control after promotion.
Lifecycle/event/import metadata and post-promotion WM metadata checks have
a paired `sharing_storage_absence(description, ownerPort, peerPort, sparql,
binding)` operation: one feature query must expose owner rows before the peer
can satisfy absence. The WM graph query is defined once in `devnet-sharing-helpers.sh`,
which the executable and fixture tests both load. The executable has no sourcing
mode; startup/authentication/counters/options remain in the executable. Raw result headers must declare the explicit expected binding. A failed or empty control blocks
absence acceptance. The local fixture test deliberately returns an ACL-filtered
empty API view while the raw store contains a seeded private assertion; the
physical zero assertion correctly fails.

Scoped API queries remain observations of WM/SWM/VM **visibility**. The four WM
view checks and section 8d's excluded SWM check use SELECT cardinality, because an ACL-filtered
empty SELECT is a valid visibility observation while zero COUNT rows are invalid.
Physical graph/meta claims were not changed to visibility claims.
`API_PORT_BASE` and `DEVNET_DIR` let sharing run on an isolated layout.

## Sibling migration and remaining work

Small direct fixes with parent-shell tests:

- `v10-rc-validation.sh`: four absence observations (peer/private email,
  publisher/private email, peer WM, and subgraph/root view) no longer default
  invalid observations to zero.
- `devnet-probe-cg-phonebook.sh`: every COUNT observation validates transport,
  envelope, alias `n`, row cardinality and integer term. A valid zero for one
  node's profile on another is asked again up to a limit, and then fails. On an
  Edge it is also the starting point: the Edge then has to fetch the profile.
- `devnet-test-invite-flow.sh`: outsider API visibility check no longer turns an
  API error into empty bindings. Its separate physical store checks remain.

The scripts that a release ran at that time (comprehensive, full sweep and rfc38-all)
were inspected. Those of today are in `devnet/suites.json`.

Follow-ups left to subsequent migrations, rather than changing their recovery
contracts mechanically:

- RFC38 curator-offline-midbatch, revocation and late-joiner use permissive
  `sparql_count` prefix parsing; unclean-restart uses a jq/sed numeric prefix.
  Their deadline/recovery adapters and mixed backend observations need targeted
  scenario tests before switching semantics.
- Invite-flow has other metadata/ownership readers with missing-binding
  defaults, and a raw store COUNT helper that reads only its first row. This PR
  fixes the direct outsider API false pass, not the complete invite suite.
- SWM ownership/restart uses strict positive assertions but does not fully
  distinguish HTTP/API observation failure. Publish, reject, CLI invite and
  random-sampling mix endpoint-specific result/error checks; they need their
  own envelope migrations, not a generic query rewrite.
- Several RFC38 suites default missing log baselines to zero; hub-rotation and
  phonebook identity checks default missing identity fields; libp2p soak has
  grep-count fallbacks. These are log/identity/delivery observations outside
  this query parser's contract.
- The SWM soak preflight already requires both seeded cross-peer subjects and
  rejects malformed/error responses; full-sweep and rfc38-all already treat
  MISSING as nonzero. They were inspected and retained.

No CI workflow, root package.json, test route, release command, regression
registry or acceptance profile is changed.

## Comprehensive runner boundary

The runner writes PLAN.json before executing its registered selection, then
REPORT.json with individual PASS, FAIL:<original code>, MISSING, CANCELLED and
NOT_RUN states. While work is active it records RUNNING. The pure summary
preserves confirmed failures alongside incomplete evidence; empty,
zero-executed, missing or unfinished runs are INCONCLUSIVE. A complete run with
only valid suite exit zeros remains PASS.

The EXIT finalizer first turns RUNNING into CANCELLED and PENDING into NOT_RUN.
`comprehensive-report.mjs` derives JSON, Markdown, console totals and the selection
exit from that one finalized snapshot and `summarizeComprehensive`; the shell no
longer maintains a second set of totals. Both reports include all totals,
individual suite states, overall/selection outcomes, interruption and filters.

After every suite the runner asks each node for its status. One that stopped
answering during the suite, and still doesn't after NODE_HEALTH_WAIT_SEC (60),
is named with that suite, whose result becomes FAIL:NODE_DOWN if it had passed;
later suites only get the note that they ran without it. REPORT.md counts and
quotes each suite's WARN and NOT RUN lines, those of its parts' logs in
parts/<suite> included
(all of them are in warnings/<suite>.txt). A soak shorter than its default makes
the run a partial one. A suite that needs another one's result is NOT_RUN, with
the reason, when that one did not pass.

A suite with `"exit3": "SKIPPED"` in `devnet/suites.json` ends with 3 when it could
not test anything. That is recorded as SKIPPED, with the end of its log in the
report: neither a pass nor a failure of the product. FAIL_FAST does not stop at it,
and a run that has one is INCONCLUSIVE and exits non-zero. The table of the
workflow shows it as not passed, too. Exit 3 of any other suite stays FAIL:3 (for
the two aggregators it means three failed scripts).

Suites run in separate Bash process groups. Cancellation sends SIGTERM to the
active group, allows recovery/EXIT cleanup and its descendants to finish, then
reaps the suite before finalizing the reports. The grace defaults to 300 seconds to allow RFC49’s sequential restart/health
recovery (`DEVNET_CANCEL_GRACE_SECONDS`, 1–3600 seconds; invalid values use the default), with SIGKILL for unresponsive processes and a
bounded settling wait. Zombies do not count as active work. The legacy signal
exit remains 130 or 143; devnet node supervisors intentionally detach in
`devnet.sh:start_node` / CLI lifecycle and stay outside the suite group; cancellation never produces complete success.

The report writer is an explicit legacy-exit adapter: complete selection success
returns 0; selection failures/incompleteness return 1. Preflight exit 2 and
signal exits 130/143 remain unchanged. Existing suite exit 2 remains FAIL:2;
it is never guessed to mean the new observation helper's INCONCLUSIVE state.

Skip flags and SOAK_ONLY are recorded as `filters`. A completed filtered
selection may return legacy exit 0 for exploration, but `partial:true`, overall
`outcome:INCONCLUSIVE` and `completeSuccess:false` prevent it from certifying a
complete run. `selectionOutcome` describes only the selection. This is not an
acceptance profile or release receipt system.

### One list of suites

`devnet/suites.json` holds the suites: `comprehensive` is what
`scripts/devnet-comprehensive.sh` runs, in this order, and `networkExtras` are
suites that it runs only when somebody names them; the nightly runs all of them. The runner and the workflow below
read the same list (`devnet-suites.mjs`). A new suite needs one entry there.

`ONLY_SUITES="rfc49-catalog devnet-soak-rs" ./scripts/devnet-comprehensive.sh`
runs the named suites on the running devnet. Such a run is partial, like one with
a skip flag.

### Side by side on GitHub's machines

The workflow **Network tests** (`.github/workflows/network-tests.yml`) builds once
and then runs every suite on a fresh six-node devnet of its own, up to 15 at the
same time. All suites took 55 minutes on 25 December 2026, with 5 for the build.
How many suites and networks there are, and how long they take in a row by the times in
the list, comes from `scripts/lib/qa/devnet-suites.mjs jobs` (see below). The nightly calls it on
`testnet-canary` with the word `night` (see
[the nightly profile](../../../docs/ci-nightly-profile.md#devnet-suites)). Start it
by hand for a branch or tag. For an older commit, push a branch that ends there:

```bash
gh workflow run network-tests.yml --ref main                              # every suite once
gh workflow run network-tests.yml --ref main -f suites=comprehensive      # the suites of a release run
gh workflow run network-tests.yml --ref main -f suites=rfc49-catalog -f times=5
gh workflow run network-tests.yml --ref main -f suites=none -f in_a_row=true
gh workflow run network-tests.yml --ref v10.2.7                           # a released version, from 10.2.7 on
```

What such a run would start, with its networks and minutes (`SUITES` takes the same
words as `suites` above):

```bash
SUITES=all TIMES=1 IN_A_ROW=true node scripts/lib/qa/devnet-suites.mjs jobs \
  | jq -r 'length as $n | "\($n) networks", (.[] | "\(.minutes) min  \(.name): \(.suites | length)")'
```

- **One suite several times** (`times`, up to 10) tells a flake from a defect: the
  table says how often it passed. One run starts at most as many networks as `MAX_JOBS`
  in `scripts/lib/qa/devnet-suites.mjs` says: enough for all suites once and the run in
  a row, or for the suites of a release run three times.
- **In a row** (`in_a_row`) runs the suites of a release run and a few more on one
  network: first `devnet-comprehensive.sh` with everything but the upgrade suite, then the extras
  marked `inARow`, and the upgrade suite last: it replaces the network, and the extras
  are there to meet the used one. Some defects only show on a network that has been
  used for a while, so the side-by-side run does not replace it.
- **Two halves of one test share a network** when the second reads what the first left behind:
  `rc11-promote-finish` waits for the job that `rc11-promote-crash` interrupted. In
  the list the second one carries `after`. Asked for alone, it brings the first one
  along. With `needs` as well, it is reported as not run when the first one failed.
- **The regression scripts share two networks**, one for the two that stop a store.
  Most take less time than the start of a network. Asked for alone, a script brings
  the first of its network along.
- **The upgrade suite replaces its network** with one on the previous release. It
  fetches that tag and builds it (about seven minutes) under `.devnet-versions/`.
- **The network** has the settings of a release run: publisher on, the shipped RPC
  budget, managed Oxigraph on nodes 1-2, Blazegraph on 3-4, external Oxigraph on
  5-6. A suite can add settings of its own (`network`), which the table doesn't
  show. The recovery harnesses start their own nodes and get no devnet; what they
  recorded is kept with the logs, masked. A job fails when a container is missing; `devnet.sh` alone would go on with
  another store.
- **The result** is one table on the page of the run: suite, result, minutes,
  version and commit, and the store of each node. The result of a suite also says
  how many lines of its logs say NOT RUN: a pass with such lines is no full one. A suite
  without a result counts as failed, and so does a run in which any job did not end well, whatever its rows
  say; in the nightly, that leaves out the suites that only warn. A failure of a suite
  with a known, not yet corrected fault (`known` in the list) says that it may be that
  one; the log shows which check failed. When such a
  suite passes, the table says that the note can go. "Re-run failed jobs" keeps the
  results of the jobs that passed. The table is kept for 14 days and the logs for 7.
- **Masked in the logs:** the values in the network's own key and token files; what
  follows `Bearer`, or a name like private key, admin key, API key, secret, password or
  token; agent tokens; wallet addresses that start with `0x`; IPv4 addresses, and IPv6
  addresses in the form `/ip6/…`. An address keeps one label in all logs of a job.
  **Not masked:** a key that a suite makes up and prints without such a name,
  the words of a mnemonic, addresses without `0x` or inside call data, IPv6 addresses in
  brackets, peer ids and transaction hashes. All of them belong to a network that is
  gone when the job ends.

The versions before this workflow have no list of suites, so it cannot test them.
Its logs and files are public, like those of every run in this repository.

### All test files on Blazegraph

Most of our tests open the built-in store, while many nodes run on Blazegraph. The workflow
**Tests on Blazegraph** (`.github/workflows/blazegraph-tests.yml`) runs the same files once
more with an empty Blazegraph namespace wherever they open that store. So their own
expectations check Blazegraph's answers. The nightly starts it on `testnet-canary` with all
files, where it only warns. By hand, for a branch or tag:

```bash
gh workflow run blazegraph-tests.yml --ref main                                      # all files
gh workflow run blazegraph-tests.yml --ref main -f machines=1 -f files=packages/query/test/query-engine.test.ts
```

- **Which files.** All of `agent`, `publisher`, `query`, `storage` and `cli`, and those of a few other packages that
  name a store (`WHOLE` and `SOME` in `blazegraph-tests/plan.mjs`). `skip` in the list below names those that can't work
  there. One that you name yourself runs anyway. The files of `cli` run with the newer Node that CI uses for them.
- **The list of known cases** is `blazegraph-tests/known.json`. It says which cases are red there, sorted by why, each
  with the beginning of its error (`#` stands for a number). It can be a short one, or several, when the text changes from
  night to night. Most of them test something that only the built-in store has, or expect it to answer at once. Those
  under `fault` have an issue, and nobody has looked at those under `open` yet.
- **What counts as new.** A red case that isn't on the list with this error, stays red when its file runs a second time
  alone, and doesn't fail with the same text on the built-in store of the same machine. All of its errors count there
  with their whole text, not only the first line that the page shows. When there was no time for one of these tries, or
  the case didn't run in it, the page says so beside the case, and likewise when it fails there with another text. The
  page also names the files that didn't end, ran with neither store or skipped every case, and says when a night has far
  fewer files that open a store than `withStore` on the list. An error that no case waited for is on the page, too, but
  doesn't count.
- **After a night.** Correct the node or the test, or put the case on the list under its reason. The artifact `blazegraph-tests`
  holds a `known.json` in which the new cases stand under `open` and those that turned green are gone, a
  `seconds.json` with the times by which the files are shared out, and a `results.json` with every reason. Take over from
  them what you have looked at. A file that was renamed is on the page as gone: rename it on the list, too.
- **Tests with Blazegraph cases of their own** run those, too: every file gets the address of an empty namespace in
  `BLAZEGRAPH_TEST_URL`. The nightly uses the image that nodes run, while the lane in `ci.yml` has an older server. In
  the comparison with the built-in store these cases are skipped, because they would only ask Blazegraph once more.
- **A store that opens in another process** stays what the test names, for example when it starts a whole node. For those the
  local networks have Blazegraph nodes.
- **A control runs first on every machine**, once with each store (`blazegraph-tests/*.control.mjs`). It fails when
  the tests would quietly use the built-in store, when the comparison wouldn't use it, or when a clock that a test moves
  doesn't wait for the store. Then nothing else runs there.

To try one file on your machine, in an installed and built checkout with Docker:

```bash
docker run -d --rm --name blazegraph-tests -p 127.0.0.1:9999:8080 "$(node packages/cli/blazegraph-image-metadata.cjs blazegraph-image.json image)"
FILES=packages/query/test/query-engine.test.ts MACHINES=1 node scripts/blazegraph-tests.mjs plan /tmp/blazegraph/plan.json
BLAZEGRAPH_TESTS_SERVER=http://127.0.0.1:9999/bigdata node scripts/blazegraph-tests.mjs run /tmp/blazegraph/plan.json 1 /tmp/blazegraph
node scripts/blazegraph-tests.mjs summary /tmp/blazegraph/plan.json /tmp/blazegraph/result /tmp/blazegraph/page
```

## Verification

Run the focused files and the existing tooling lane:

```bash
node --test scripts/lib/__tests__/query-observation.test.mjs \
  scripts/lib/__tests__/devnet-comprehensive.test.mjs
pnpm test:scripts
pnpm lint
pnpm test:inventory
```

The focused lane exercises the real Bash wrapper, a local HTTP fixture, actual
sharing helper operations and the actual RC/invite privacy assertions, the full
phonebook script with controlled dependencies, authorization/physical controls,
and the real comprehensive script with disposable fixture suites. No shell
source slicing, fixed-line regex extraction or assignment-count check is used.
The cancellation fixtures record actual suite/descendant/recovery PIDs, wait for
live readiness and check that delayed recovery completed and all PIDs are already
gone at runner exit for both SIGINT and SIGTERM. A TERM-ignoring fixture exercises
the bounded SIGKILL path; cleanup runs even on failure. JSON and Markdown states
and totals must match for complete, missing, fail-fast, interrupted and preflight
fixtures. WM fixtures execute the generated SPARQL in the existing Oxigraph
engine against numeric WM, legacy assertion, shared-memory and unrelated-context
graphs rather than manufacturing rows from a query substring. RC/invite tests
call the same functions from `devnet-privacy-helpers.sh` as the suites, checking
exact request scopes/projections and valid empty/leaked/invalid responses. Raw boundary
fixtures check resolver exit 2/empty stdout and no query acquisition for directory
confinement, API port matching, chain identity, loopback and embedded-store rules.
The missing-only, empty, fail-fast, mixed FAIL/MISSING, cancelled and complete
cases are behavioral tests, not only reducer tests.

### Initial delivery results (`97308b2a1`)

- Focused parser/wrapper/parent-shell and comprehensive tests: **72 passed,
  0 failed** (63 observation tests and 9 runner tests).
- Existing `pnpm test:scripts` lane: **474 passed, 0 failed**.
- `pnpm lint`: exit 0; incoming-copy boundary 0 violations; disabled-test
  audit 64 existing findings and 0 additions. No lint baseline was changed.
- `pnpm test:inventory`: exit 0; 2,108 test files verified across 22 Vitest
  packages and explicit secondary systems. No route change was needed.
- Bash syntax checks for the six touched shell files and `git diff --check`:
  exit 0.
- Local prerequisite build, using Node 22.23.2:
  `pnpm -r --filter @origintrail-official/dkg... --filter '!@origintrail-official/dkg-evm-module' run build`:
  exit 0. Native SQLite was rebuilt locally for the installed Node ABI.

The full sharing smoke ran on a fresh five-node devnet in this worktree using
Hardhat :18547, APIs :19401–19405, libp2p :20401–20405 and managed Oxigraph
:17901–17905. Its overlay used only local bootstrap peers/RPC, disabled updates,
and no public relays. It created and imported the private project, completed
join/approval, and passed the raw physical graph/lifecycle/event/import-metadata
isolation checks (sections 3a–3d). At section 3e the scoped API returned HTTP
503 with code `CONTEXT_GRAPH_READ_AUTHORITY_UNAVAILABLE`; the strict adapter
printed INCONCLUSIVE and aborted the suite with legacy exit 1. The full sharing
suite therefore **did not pass or complete**. Later sharing sections and the
mixed-backend matrix are unvalidated. The disposable nodes and chain were
stopped; generated deployment changes were restored. No existing node data or
public network was used. Comprehensive behavior is validated with disposable
fixture suites, not claimed as a real complete release devnet run.

### Initial defect-restoration demonstrations (`97308b2a1`)

At the initial-delivery revision, after restoring only the exact `count_integer` function from the base revision,
this regression exited 1:

```bash
node --test --test-name-pattern='parent sharing shell rejects ambiguous COUNT' \
  scripts/lib/__tests__/query-observation.test.mjs
```

The tested parent incorrectly exited **0**, printed `FALSE_PASS`, and made the
assertion fail (`expected: 1`, `actual: 0`). The response had zero COUNT rows;
the original parser invented zero. Restoring the fixed function makes it pass.

After temporarily restoring the complete original `devnet-comprehensive.sh`,
this regression also exited 1:

```bash
node --test --test-name-pattern='missing-only run is incomplete and nonzero' \
  scripts/lib/__tests__/devnet-comprehensive.test.mjs
```

All **15** registered suites were MISSING, with PASS=0 and FAIL=0, yet the tested
original runner exited **0** (`expected: 1`, `actual: 0`). Restoring the fixed
runner makes it pass. Both demonstrations restored the fixed source before the
final focused/tooling validation; neither defective variant is committed.

### First PR review follow-up validation (`e7aa9cb0b`)

The seven initial review comments were addressed by direct interfaces and paired
controls. This revision’s lifetime regression allowed processes time to disappear
after the runner exit, so it missed the cleanup-wait defect found in the next
review. Its shared RC/invite and substring WM fixtures were also too weak; the
second follow-up below replaces those tests and corrects cancellation.

- Focused lane: **91 passed, 0 failed** (82 observation tests and 9 runner tests).
- Existing `pnpm test:scripts`: **493 passed, 0 failed, 0 skipped**.
- Lint, inventory (2,108 files), six shell syntax checks and diff checks: exit 0.
- Complete phonebook fixture executions preserve both positive success and
  advisory-zero success. A denied empty SELECT passes sharing's section 8d
  operation; HTTP/API errors, malformed replies and real leaked rows do not.
- Matched owner/peer fixtures verify owner-positive/peer-empty success,
  empty-owner refusal before querying the peer, and a seeded-peer leak failure.
- Resolver rejection fixtures verify exit 2, empty stdout and zero query
  acquisition. The cancellation fixture verifies both recorded PIDs disappear.

Four temporary defect-restoration checks each exited 1 for its intended reason,
then restored the fixed source before the final passing lanes:

| Temporary defect | Selected regression | Observed failure |
| --- | --- | --- |
| Restore pre-review `assertObservation` | `JSON-mode assertion preserves validated bindings` | successful CLI output has undefined bindings instead of the validated array |
| Restore COUNT behavior for excluded SWM | `sharing excluded SWM check handles valid denied empty SELECT` | parent exits 1 instead of expected 0 |
| Remove `terminate_tree` from cancellation | `interruption terminates the ready suite and descendant` | suite PID is still alive after reported cancellation; cleanup stops both fixtures |
| Remove the devnet chain restriction | `raw store boundary rejects non-devnet chain without query acquisition` | resolver exits 0 instead of expected 2 |

Use `node --test --test-name-pattern='<selected regression>'` with the
observation or comprehensive test file to reproduce the corresponding check.
These review fixtures use only newly created temporary stores/processes. No
product daemon was restarted for the follow-up; the initial sharing smoke's
HTTP 503 limitation remains, and no complete live sharing or mixed-backend
success is claimed.


### Second PR review follow-up validation

The three red findings and both adjacent maintenance comments are addressed:

- Cancellation owns a separate process group, waits for delayed recovery and
  descendants (including recovery left after the suite leader exits), reaps the
  suite, and uses a bounded SIGKILL fallback. SIGINT/130 and SIGTERM/143 survive.
  RFC49's recovery was inspected: `devnet.sh` starts detached CLI supervisors,
  so intentional recovered nodes are outside the cancelling suite group. No
  real RFC49 recovery or product daemon was executed for this follow-up.
- The RC reader (`rc_publisher_privacy`) and the invite outsider assertion are callable
  operations in `devnet-privacy-helpers.sh`, used by both suites and tests.
  Inputs are API URL, token, subject and context (plus the peer label for RC).
  Exact queries/projections/scopes are checked for valid empty results, visible
  rows, HTTP/API errors, malformed replies and missing bindings. RC failure
  counters and invite's immediate exit retain their public semantics.
- The generated WM query and actual owner control execute against the existing
  storage workspace's Oxigraph engine. Numeric-only and mixed numeric/legacy
  fixtures include unrelated contexts and the same context's shared-memory
  graph. The selected graph set must be exact.
- `devnet-sharing-helpers.sh` contains the callable sharing operations. Its
  callers supply AUTH/DEVNET_DIR and check/fail reporters. Loading it preserves
  PASS=7, FAIL=8, WARN=9 and disabled nounset/pipefail. The executable no longer
  has a sourcing mode.
- JSON, Markdown, console summary and selection exit use one finalized suite
  snapshot and one reducer; separate shell counters/report rendering are gone.
  Complete, missing, fail-fast, preflight, signal and partial-run semantics are
  checked, including identical states and all six totals in both reports.

Observed with Node 22.23.2 and macOS Bash 3.2.57:

| Check | Result |
| --- | --- |
| Focused observation/runner files | **124 passed, 0 failed, 0 skipped** (111 observation + 13 runner) |
| Existing `pnpm test:scripts` | **526 passed, 0 failed, 0 skipped** |
| `pnpm lint` | exit 0; no baseline edits |
| `pnpm test:inventory` | exit 0; 2,108 test files across 22 packages/secondary systems |
| Seven Bash syntax checks; unstaged/staged diff checks | exit 0 |

The final source passed both full lanes after these three temporary mutations
were restored. Every selected mutation regression exited **1**:

| Mutation | Selected regression | Intended failure |
| --- | --- | --- |
| Restore the prior immediate cancellation implementation | `interruption waits.*\(SIGTERM\)$` | runner exits before delayed recovery marker exists |
| Restore invite's permissive missing-result/bindings reader in its callable assertion | `actual invite_outsider_privacy assertion handles API error` | parent reports PASS/exit 0 for an HTTP-200 API error, expected 1 |
| Negate the numeric WM inclusion predicate | `generated WM query and owner control execute against numeric-only WM RDF` | selected graph set contains shared memory and omits the numeric WM seed |

Reproduce with `node --test --test-name-pattern='<selected regression>'` and
its corresponding focused test file after applying only the stated mutation.
No defective variant is committed. All new fixtures/stores/processes are fresh
and local. The initial sharing smoke remains incomplete at HTTP 503
`CONTEXT_GRAPH_READ_AUTHORITY_UNAVAILABLE`; later sections, mixed backends and
integration with the overlapping #2800 / different-base #3031 remain unvalidated.
No existing node data, CI, root package/test route, release tooling, registry or
acceptance profiles changed. No live-network, deployment, merge or channel
operation was performed.
