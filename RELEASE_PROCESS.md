# DKG Release Process

This document defines the release and rollout workflow for the blue-green auto-update system.

## 1) Source of truth, branch flow, and release gates

- Work is merged to `main` via pull requests.
- Release tags are created from commits already on `main`.
- Nodes update either:
  - by branch/ref (`dkg update`), or
  - by explicit version (`dkg update <version>`).

The release order is:

1. Merge all release-bound work to `main`, resolving every bug found by code review and CI before merge.
2. Run the comprehensive devnet test suite against the resulting `main` commit.
3. If devnet passes, publish a canary/prerelease and promote it to the `testnet` update channel; run the testnet smoke test.
4. If the testnet smoke test passes, publish the stable release and promote the `mainnet` update channel.
5. Run the mainnet smoke test and validate the published packages, GitHub Release, and update channel.

If any gate fails, fix it through a reviewed PR into `main` and restart from the relevant gate. Do not tag or publish from a feature branch.

## 2) Versioning and tag naming (SemVer)

Use `v`-prefixed tags:

- Canary: `v10.0.0-canary.1`, `v10.0.0-canary.2`, ...
- Beta: `v10.0.0-beta.1`, `v10.0.0-beta.2`, ...
- Release candidate, only once the build is intended to be final: `v10.0.0-rc.1`, `v10.0.0-rc.2`, ...
- Stable: `v10.0.0`, `v10.0.1`, ...

Rule: a stable release tag (`vX.Y.Z`) should only be created for production-ready builds.

## 3) Package version alignment

This is a **single-version release set**: every release `package.json` moves in lockstep to the release version. Before tagging, bump the `version` field in **all** of them — the root (`dkg-v10`) plus every `packages/*` (~20 files, including the two private packages, so the publish graph stays aligned). Internal dependencies use `workspace:*`, which pnpm rewrites to the concrete version at publish time, so a partial bump would ship a skewed dependency graph.

They are all aligned today, so a scoped find-and-replace is safe:

```bash
# review, then bump (macOS sed shown; drop the '' on GNU/Linux)
grep -rl '"version": "<OLD>"' package.json packages/*/package.json
sed -i '' 's/"version": "<OLD>"/"version": "<NEW>"/' package.json packages/*/package.json
git diff --stat   # expect ~20 package.json, version-only
```

A version-only bump does **not** touch `pnpm-lock.yaml` (the lockfile records only third-party versions), so `pnpm install --frozen-lockfile` stays valid. Do the bump on a branch and land it via a reviewed PR (matches every prior release — e.g. #1497 for 10.0.3). The release helper below hard-gates that every release package version equals the tag, including private `packages/*` workspaces and the root package.

Before tagging or publishing, verify the single-version invariant across the root package and every release package:

```bash
pnpm release:verify-versions --version X.Y.Z
```

## 4) Comprehensive devnet gate on `main`

Before any canary tag is created, verify the exact `main` commit that will be tagged:

From repo root:

```bash
git fetch origin
git checkout main
git pull --ff-only origin main
git rev-parse --short HEAD
```

The devnet of this gate must have a node on Blazegraph. `devnet.sh start` puts nodes 3 and 4 on it when Docker can run the pinned image and otherwise falls back to Oxigraph with a note; the suite's `issue-3198-content-shapes` entry fails on such a devnet, because a store that returns a literal in another form than it was given is exactly what an all-Oxigraph devnet cannot show. Where the image cannot run (Apple silicon), start the native server before the devnet, add `DEVNET_BLAZEGRAPH_CTX=blazegraph` to the `devnet.sh start` line below, and stop it after `devnet.sh stop`:

```bash
BLAZEGRAPH_JAR=/path/to/blazegraph.jar ./scripts/devnet-blazegraph-native.sh start
# ... the gate, with DEVNET_BLAZEGRAPH_CTX=blazegraph on the start line ...
./scripts/devnet-blazegraph-native.sh stop
```

Run the comprehensive devnet suite on that checkout:

```bash
./scripts/devnet.sh clean
DEVNET_ENABLE_PUBLISHER=1 ./scripts/devnet.sh start 6
./scripts/devnet-comprehensive.sh
./scripts/devnet.sh stop
```

Keep the generated devnet report with the release notes. If this gate fails, fix `main` through PR review and rerun the gate before tagging.

The run ends with the regression scripts and the upgrade suite (`scripts/devnet-test-upgrade.sh`). The upgrade suite replaces the devnet with one on the previous release (`DEVNET_UPGRADE_FROM`, by default the newest release tag that is not above the workspace version), writes through it on every store, restarts every node on this checkout's build with the same data, and requires that the network still serves what it held and can publish and receive again. It needs Docker, and the first run on a tag builds that tag once under `.devnet-versions/`.

A suite that could not test anything is reported as `SKIPPED` and the run as `INCONCLUSIVE`. That is not a pass: remove the cause (for example a devnet started without `DEVNET_ENABLE_PUBLISHER=1`) and run the gate again.

The workflow "Network tests" runs the same suites side by side on GitHub's machines, for an earlier answer or to repeat a single suite (see [`scripts/lib/qa/README.md`](./scripts/lib/qa/README.md#side-by-side-on-githubs-machines)). It does not replace this gate.

## 5) Canary tagging workflow

Create and push the canary/prerelease tag from the devnet-validated `main` commit. Certify that commit first (§6a). Tags **must be signed** (`git tag -s`), with a key your GitHub account has as a signing key: the staging workflow (§6b) asks GitHub to verify the signature and stages nothing for a tag that is unsigned or that GitHub can't verify.

```bash
git tag -s v10.0.0-canary.1 -m "DKG v10.0.0 canary 1"
git push origin v10.0.0-canary.1
```

Pushing a `vX.Y.Z` tag starts the staging workflow. For a prerelease tag like this one, start it by hand (§6b).

## 6) Publishing to npm

CI certifies the packages of a release and stages them on npm. A staged version is not public until a maintainer approves it on npmjs.com, and a maintainer moves every dist-tag that nodes update from. In order:

1. **Certify** the candidate in CI and fetch the certified packages (§6a). The release decision (§6a.1) and every later step use exactly those bytes.
2. **Stage** them by pushing the signed tag: the *Stage npm packages* workflow stages the packages certified for the tagged commit, with the dist-tag `canary` (§6b).
3. **Approve** them on npmjs.com, after comparing what npm holds with the certified packages (§6b).
4. **Promote** the release: move `testnet`, and later `latest` and `mainnet` (§6b.2).

CI holds no npm token. npm lets the workflow stage and nothing else (§6b.1): publishing, approving and moving a dist-tag all need a maintainer's second factor. A maintainer runs the `pnpm release:*` commands below from a clean checkout of the release commit.

### 6a) Prepare and certify immutable package bytes

A release uses the packages CI certified for the commit its tag will name. Once
that commit is final and pushed, run `package-certification.yml` for it. When the
run has passed, after about 15 minutes, fetch its packages into a new directory
outside the checkout, and keep that directory with the release evidence:

```bash
COMMIT=<full commit SHA>
VERSION=X.Y.Z
gh workflow run package-certification.yml --repo OriginTrail/dkg \
  --ref <branch at that commit> -f candidate="$COMMIT"
# When the run has passed:
CERTIFIED=<new directory>
pnpm release:fetch-certified --commit "$COMMIT" --out "$CERTIFIED"
BUNDLE="$CERTIFIED/package-set"
ATTEMPT="$CERTIFIED/package-attempt"
pnpm release:verify-package-certificate --bundle "$BUNDLE" --certificate "$ATTEMPT/receipt.json" \
  --commit "$COMMIT" --version "$VERSION" --profile installed-local-rdf-v1
```

`--ref` has to be a branch or tag at that very commit: only a run that took the
workflow itself from the release commit counts. A push to `main` starts one for
the pushed commit. After a merge that is the merge commit, so if the tag names the
release branch's last commit, start a run for that one as shown.

Every build records its time, so two runs for one commit give different bytes.
Certify a candidate once, then test, tag and promote what that run produced. If
several runs certified the commit, `--run RUN_ID` picks one, here and when
staging (§6b). GitHub keeps the packages for 14 days, so push the tag within
that time.

The rest of this section describes what certification does, and how to rehearse
it locally. A release never uses a rehearsal's packages. Use Node 22 and the
repository-pinned pnpm. Docker must be available. Day-to-day
implementation PRs target `testnet-canary` per `.github/CONTRIBUTING.md`; real
release authorization still requires the signed tag on `main` described above.
A local rehearsal uses the candidate's **existing version**, without a tag,
version bump, npm credentials, public publication or channel mutation.

From a clean commit (keep output directories outside the checkout):

```bash
COMMIT=$(git rev-parse HEAD)
VERSION=$(node -p "require('./package.json').version")
BUNDLE=/tmp/dkg-package-set-unique
ATTEMPT=/tmp/dkg-package-attempt-unique
node scripts/release-packages.mjs prepare-packages --version "$VERSION" --out "$BUNDLE"
pnpm release:certify-install --bundle "$BUNDLE" --commit "$COMMIT" --version "$VERSION" \
  --profile installed-local-rdf-v1 --out "$ATTEMPT"
pnpm release:verify-package-certificate --bundle "$BUNDLE" --certificate "$ATTEMPT/receipt.json" \
  --commit "$COMMIT" --version "$VERSION" --profile installed-local-rdf-v1
```

Preparation owns a **new** directory. It performs frozen dependency installation,
the full UI-inclusive build, version/runtime-guard checks, unconditional CLI asset
materialization, and `pnpm pack` on every package from the existing public-package
discovery. `pnpm pack` rewrites workspace dependencies; `npm pack` is not an
interchangeable substitute. Actual tarball manifests are checked for escaped
workspace/link/local-file references and exact internal versions. Private
build-only workspaces may appear as rewritten development dependencies; runtime,
optional and peer dependencies must resolve within the public prepared set. The compiler
stamps build identity once during the build; preparation retains that stamp.
Later commands never regenerate it. Its historical `distTag: monorepo` field is
build provenance, **not the deployed channel**. npm dist-tags remain deployment
metadata and can change without changing the tarball.

`manifest.json` schema 1 records the full source commit, tracked-input digest,
lockfile/config hashes and copies, actual tools, full expected package set and
relationships, per-tarball byte size/SHA-256/SHA-512 integrity, packaged file
hashes, asset contract, compiler identity, lockfile baseline, family pin policy
and build/install/pack elapsed milliseconds. `packageSetDigest` is SHA-256 of UTF-8
JSON with object keys recursively sorted, no whitespace, array order preserved,
and the top-level `packageSetDigest` field omitted. This certifies the actual
bytes; it does not claim reproducibility across machines. Tracked source must
remain clean and unchanged across preparation; ignored generated build outputs
are allowed. Uncommitted source cannot produce a certifying bundle.

Certification installs the CLI into both an empty Core-style hoisted release slot
and an actual `npm install --global --prefix` Edge prefix, with fresh homes,
caches and npm configuration. Lifecycle scripts and native setup remain enabled.
A disposable registry overlay serves candidate tarballs and refuses all fallback
for `@origintrail-official/*`, including public packages at the same version.
Unrelated dependencies use the npm registry upstream. Both physical dependency
trees, npm's full `ls` output, versions, available integrities and explicit
permitted non-family drift from pnpm are retained. Global npm does not emit a lockfile: the observer hashes candidate archives
actually fetched into the fresh npm cache and retains the archive index; local
installs also use npm's hidden lockfile. Every installed internal file
must match its prepared tarball. The current libp2p family must have exactly one
copy of each pinned version. These pins do **not** freeze unrelated transitives.

The installed product container never mounts the checkout, workspace modules or
build outputs. Before runtime execution it is disconnected from the install
network and attached only to an internal Docker network. Its sole fixture gateway
then exposes only an owned local Hardhat chain started through the existing chain
harness. The shipped testnet genesis overlay is read unchanged, with relay and
bootstrap access disabled, all RPC/wallet endpoints explicitly set to the local
fixture, and auto-update/telemetry disabled. No public network is joined. Each layout declares these required cases before execution: `install`,
`dependency-policy`, `cli-identity`, `runtime-assets`, `daemon-status`,
`rdf-readback`, `graceful-restart`. The CLI binary, UI/config/helper assets,
`/api/status`, an editable RDF draft (`finalize: false`) written/queried through
public APIs, and graceful restart
with the same data directory are checked. No store override is applied: this
profile exercises the default persistent `oxigraph-worker` store. Both layouts
run a single edge-role daemon; layout coverage is not a multi-role topology test.

Every attempt gets a fresh ID and directory; failed attempts are never rewritten
to PASS. `receipt.json` binds the package digest, subject, tool revision,
OS/architecture/Node/npm, layouts, required cases, tree digests, times and hashed
reports/logs, including both raw query responses. In CI it also records workflow/run/attempt. `FAIL` means an observed
case failed; `INCOMPLETE` means execution or evidence is incomplete. Missing,
skipped, cancelled, timed-out and zero-case reports cannot pass. The read-only
verifier accepts the intended commit/version/profile from the caller and derives
the expected package/asset/pin policy from that candidate checkout, rather than
trusting the receipt's own subject. Paths inside portable evidence are relative.
This local consistency check is **not cryptographic proof of who executed it**;
retain authenticated Actions artifacts for CI runs. There is no new signing PKI.

Global npm installs do not produce a lockfile. The versioned `npm10-cacache19-v1`
adapter reads the fresh installer's bundled cacache 19 through npm 10 and hashes
the fetched candidate archives; its exact npm/cacache versions are recorded and
verified in each report. This is an explicit tooling dependency on the pinned
container image. A different npm/cache major requires an adapter compatibility
update and a new rehearsal. Cache acquisition and record interpretation are
separate from installed-tree policy validation.

Exercise the actual installation boundary with a separate negative attempt:

```bash
pnpm release:certify-install --bundle "$BUNDLE" --commit "$COMMIT" --version "$VERSION" \
  --profile installed-local-rdf-v1 --out /tmp/dkg-negative-unique --negative-control missing-ui
# Expected: nonzero exit and FAIL receipt, after deleting the installed UI index.
```

Logs and diagnostic data survive failures; owned containers, networks and chain
processes are stopped. SIGINT/SIGTERM cancel active commands, attempt every owned
resource cleanup and retain an `INCOMPLETE` receipt; cleanup errors are recorded.
Each Docker cleanup command (removing a container or network, copying a layout's
data out) may run for 180 s, or for `DKG_PACKAGE_CERTIFICATION_CLEANUP_TIMEOUT_MS`
milliseconds when that is set. One that fails or runs longer leaves the attempt
`INCOMPLETE`. A host short on memory can need minutes to remove a container.
Final verification checks a prospective PASS receipt in memory; only successful
verification permits atomically replacing the durable INCOMPLETE receipt with PASS.
The initial receipt is written before execution, so SIGKILL or host loss also
leaves non-passing evidence, but cannot guarantee cleanup. Inspect resources
named `dkg-cert-<receipt.runId>-*` after a forced termination. `*-data/` contains disposable local wallet keys and is
local diagnosis only: exclude it from uploads. Portable evidence is the complete
bundle plus attempt top-level JSON/JSONL/log files. The separately named
`package-certification.yml` workflow runs automatically on every push to `main`,
including release PR merges, and certifies the exact pushed commit. It prepares
the full package set, certifies both installation layouts, verifies the receipt,
and runs the missing-UI negative control. Package bytes and attempt evidence are
uploaded for 14 days, including evidence from failed attempts, with no npm
credentials or publication. A failed run marks that commit's certification check
as failed; it does not undo the merge or automatically promote a release.

Maintainers dispatch it for the full SHA of a release candidate, as shown at the
start of this section. The workflow does not run on unrelated
PRs. Both automatic and manual runs use the selected SHA consistently for checkout,
certification, verification and artifact naming. This post-merge check does not
change the immutable planner, required checks or branch protections.
Required script tests continue through `pnpm test:scripts`; any activation as a
required candidate gate needs a separately reviewed trusted-controller pin/route
update and maintainer branch-protection decision.

### 6a.1) Verify the complete release decision

Package installation alone does not qualify promotion. Before changing a dist-tag,
assemble a portable `decision.json` next to all harness `suite-state.json`
attempts (and the downloaded nightly receipt, when the decision names a nightly
run), then run:

```bash
pnpm release:verify-evidence --bundle "$BUNDLE" --certificate "$ATTEMPT/receipt.json" \
  --commit "$COMMIT" --version "$VERSION" --profile installed-local-rdf-v1 \
  --evidence "$EVIDENCE/decision.json"
```

Promotion completes fresh authenticated CI history and artifact acquisition before asking for an OTP. Immediately after the prompt, it rechecks the installed-package certificate, decision bytes and every local evidence receipt against that qualified snapshot before the first registry write. This local check performs no GitHub requests; changed evidence requires a new qualification. CI history is qualified as of the pre-prompt acquisition, not continuously monitored while the maintainer enters a code.

The version-1 decision has these fields (full object IDs and SHA-256 file hashes
are required; placeholders below are explanatory and cannot certify):

```json
{
  "schemaVersion": 1,
  "candidate": {
    "commit": "<final product commit>", "tree": "<git tree>", "version": "<version>",
    "sourceInputsDigest": "<manifest source input digest>", "packageSetDigest": "<manifest package set digest>"
  },
  "ci": { "runId": "<successful CI run>", "attempt": 1 },
  "nightly": {
    "runId": "<successful full nightly run>", "attempt": 1,
    "receipt": { "file": "nightly-profile-summary.json", "sha256": "<file hash>" }
  },
  "harness": {
    "commit": "<full harness commit>", "profile": "local-release-v1",
    "attempts": [{ "id": "qualification-1", "receipt": { "file": "qualification-1/suite-state.json", "sha256": "<file hash>" } }]
  },
  "priorCiFailures": []
}
```

The `nightly` entry is optional. Leave it out (or set it to `null`) to release on
the CI run and the harness profile alone: `release:verify-evidence` then reports
`"nightly": null`, and promotion logs that the evidence names no nightly run. A
decision that names a nightly run must name it completely, and that run is
checked in full as described below.

Use the integrated harness profile from OriginTrail/dkg-blackbox-harness #47.
It requires eight registration/policy cells, eight functional scenarios and the
overlap leg, all with verified builds and successful process/run identities.
Keep raw child runs with suite-state. The release helper verifies their recorded
contract and identities; local harness evidence still relies on the trusted
operator/executor, like locally produced package certificates. It is not a
cryptographic attestation that an arbitrary operator ran the tests.

The helper queries GitHub using `gh` credentials: CI must be complete/successful
on the final commit. When the decision names a nightly run, its receipt must
byte-match the authenticated `nightly-profile-summary` artifact of the latest run
attempt, and the helper recomputes the nightly completeness check (all seven browser shards, mandatory lifecycle cases
and 1,000 property trials). Deleted/expired artifacts are a qualification gap;
archive them before the workflow retention expires, and re-run if the online
source required for verification is no longer available.

Every failed CI attempt found for that commit must appear in `priorCiFailures`
with `runId`, `attempt`, `classification` (`product`, `test`, `environment` or
`unknown`), an owning GitHub `issue`, and a later successful
`supersededBy: {runId, attempt}` matching the selected CI run (or the nightly run,
when the decision names one). Keep every
local harness attempt in order. A failed attempt requires
`resolution: {classification, issue, supersededBy}`; classification is `product`,
`test`, `environment` or `unknown`, and supersededBy identifies a later complete
passing harness attempt. A failure cannot be dismissed solely by relabeling it.
Local attempt history is operator supplied; the verifier does not claim to
discover unarchived private runs.

Selected CI must be a successful push, scheduled or dispatched run of the
candidate itself. Pull-request and merge-queue runs are ineligible here: GitHub's
API head SHA alone does not prove the synthetic merge tree they checked out.
The same complete dispatched nightly may satisfy both CI and nightly entries.

Promotion and direct `latest`/`mainnet` publication require `--evidence`, including
dry-runs. Canary publication can precede qualification. The package, registry and
signed-tag checks still apply. A new candidate requires fresh receipts at its
exact commit; this first implementation does not reuse receipts across equal
trees. Run `pnpm qa:check-regressions` and `pnpm qa:incident-status` to inspect
proven detectors and explicitly unresolved incident gaps before the human release
decision. Archive the decision, package bundle/certificate and raw campaign
records with the release; credentials and OTPs must not enter those artifacts.

### 6b) Stage from CI, compare, then approve on npmjs.com

After the devnet gate, with the release on `main` and its commit certified, push
the signed tag (§5). That starts the *Stage npm packages* workflow
(`stage-npm-packages.yml`). Once it has passed, compare what npm holds, approve
it, and verify the publication, all with the packages fetched in §6a:

```bash
# The run the tag started. Its summary page lists every version it staged.
gh run list --repo OriginTrail/dkg --workflow stage-npm-packages.yml --limit 3
gh run watch RUN_ID --repo OriginTrail/dkg --exit-status

npm --version   # 11.15.0 or newer; otherwise npm install --global npm@11
npm whoami      # the maintainer account that approves the packages
# Downloads every staged copy and compares it with the certified tarball. Reads only.
pnpm release:verify-staged --bundle "$BUNDLE" --certificate "$ATTEMPT/receipt.json" \
  --commit "$COMMIT" --version "$VERSION" --profile installed-local-rdf-v1 --tag "v$VERSION"

# Approve exactly the versions it lists on npmjs.com. Then run it again until it
# reports "Every package is published", and verify what the registry serves:
pnpm release:verify-published --bundle "$BUNDLE" --commit "$COMMIT" --version "$VERSION" \
  --profile installed-local-rdf-v1 --tags canary
```

**Approve** only after `release:verify-staged` has passed. Open **Staged
Packages** in the npmjs.com account settings, choose **Add to batch** on each
version the command listed (npmjs.com shows the same name, version, `canary` tag
and shasum), check that the **Batched** list holds exactly those, choose
**Approve (N)**, then **Approve packages**, and answer the one 2FA challenge.
Approve stays off while a selected version is still validating. If npmjs.com
takes fewer versions in one batch, approve them in several, in the order listed,
which puts dependencies first.

npm approves each version of a batch on its own and does not roll back the ones
that succeeded, so a batch can end partly published; `release:verify-staged` then
names every published package whose internal dependency is not published yet. For
that reason nothing is staged with a tag nodes update from (`latest`, `dev`,
`beta`, `next`, `mainnet` and `testnet`): packages are staged with `canary`, and
`release:promote` moves the others once all are published.

**What the workflow does.** Its two jobs keep npm rights away from everything
that installs packages:

- `verify` has no OIDC permission. It requires `v$VERSION` to be signed with a
  signature GitHub verifies, unmoved on origin and reachable from `origin/main`.
  It downloads the packages that `package-certification.yml` certified for
  exactly the tagged commit, checks them against their receipt and against the
  policy it derives from the tagged source, and checks the integrity of every
  version npm already has. It hands on nothing but the digest of the package set.
- `stage` runs in the `npm-staging` environment and is the only job that can
  request an OIDC token, which npm exchanges for a short-lived one that can only
  stage. It builds and installs nothing. It checks the tag again, downloads the
  certified packages itself, requires the digest `verify` checked and verifies
  receipt and tarballs again. It then has npm rehearse every package
  (`npm stage publish --dry-run`), so a missing trusted publisher shows before
  anything is staged, and stages the exact tarballs with `canary`, dependencies
  first.

npm's short-lived token can't read what npm holds staged. CI therefore compares
the integrity of the bytes npm read from disk, and `release:verify-staged`, which
uses a maintainer's npm login, downloads each staged copy (`npm stage download`)
and compares its size, SHA-256, integrity and tag. It also stops when a package
is neither staged nor published. A copy that differs names the stage id to
reject. npm names the file it downloads after the archive's own name and version,
so that download runs under Node's permission model, with npm allowed to write
only inside a fresh scratch folder: an archive whose name or version leads
elsewhere fails there with `ERR_ACCESS_DENIED` and writes nothing. Failures carry
npm's error code at most, never its output.

**When a run stops,** nothing it staged is public. Run the failed job again
(`gh run rerun RUN_ID --failed`), for example once a certification run that was
still going has passed: it passes over what is published, what npm already holds
and what npm is still processing after an approval, and stages the rest. A
same-version integrity mismatch in the registry stops every run. To start a new
run for a tag, also for a prerelease tag, or to name the certification run:

```bash
gh workflow run stage-npm-packages.yml --repo OriginTrail/dkg --ref "v$VERSION" -f certification-run=RUN_ID
```

`-f certification-run` is only needed when several runs certified the tagged
commit. If the workflow can't stage a release at all, for example because GitHub
no longer keeps the packages or because a package is new to npm and can't have a
trusted publisher yet, stage the same `$BUNDLE` from a terminal with an npm
login. The command makes the same checks, compares each copy right after staging
it, and stages only what is missing; then continue as above:

```bash
pnpm release:publish-prepared --bundle "$BUNDLE" --certificate "$ATTEMPT/receipt.json" \
  --commit "$COMMIT" --version "$VERSION" --profile installed-local-rdf-v1 \
  --tag "v$VERSION" --dist-tag canary --staged   # add --dry-run to see the plan
```

A staged version keeps the tag it was staged with; to change it, reject the
version and stage it again. Staging a package name npm has never seen also
publishes a public `0.0.0-stage` placeholder version of it.

Source cleanliness includes comparing every tracked file with its Git blob in the
claimed commit, independently of index flags and content filters. Preparation also
checks that tracked contents remain unchanged through building and packing. Ignored
generated outputs remain permitted.

### 6b.1) One-time settings for staging from CI

These are made once by a maintainer, not by the workflow.

On npm, every public package needs a trusted publisher
(`node scripts/release-packages.mjs list` prints the names). On npmjs.com it is
in the package's settings: GitHub Actions, organization `OriginTrail`, repository
`dkg`, workflow `stage-npm-packages.yml`, environment `npm-staging`, with `npm
publish` and dist-tag changes left off, since staging is always allowed. npm does
not check these values when they are saved. The same from a terminal, with npm
11.15.0 or newer (choose to skip further 2FA prompts for five minutes when npm
asks):

```bash
for package in $(node scripts/release-packages.mjs list); do
  npm trust github "$package" --repo OriginTrail/dkg --file stage-npm-packages.yml \
    --env npm-staging --allow-stage-publish --yes
  sleep 2
done
```

A new trusted publisher expires unless its first publish succeeds within two
days. npm does not say whether staging alone counts, so create them shortly
before the first release that uses the workflow, and approve that release within
those two days. An expired one can't be used or edited: delete it and create it
again (`npm trust list PACKAGE` shows its ID, `npm trust revoke PACKAGE --id ID`
deletes it). A package has to exist on npm first: stage the first release of a new
one from a terminal, then add its trusted publisher.

On GitHub:

- Create the environment `npm-staging` before the first tag, limited to tags
  that match `v*`. It needs no secret. Without it GitHub creates one with no
  protection on the first run. Required approvers are optional: npm's approval
  comes later in any case.
- Add a tag ruleset for `v*` that lets only release maintainers create, move or
  delete those tags. A tagged commit brings its own copy of the workflow, so
  whoever can push such a tag can stage packages. They still could not publish
  any: that takes the approval on npmjs.com.

### 6b.2) Promote

```bash
# Reads every package's dist-tags first, then asks for one npm one-time code
# (typing is hidden) and moves every remaining tag with it.
# --otp or NPM_CONFIG_OTP skips the question; --dry-run shows the plan only.
pnpm release:promote --bundle "$BUNDLE" --certificate "$ATTEMPT/receipt.json" \
  --commit "$COMMIT" --version "$VERSION" --profile installed-local-rdf-v1 \
  --tag "v$VERSION" --tags testnet --evidence "$EVIDENCE/decision.json"
```

Choose `latest` only for the stable release at the existing human-controlled
release stage; this procedure does not move it earlier. Move `mainnet` with the
same promotion command **only after** the existing testnet/functional release
gates. Package-smoke PASS is additional evidence, never a replacement for
comprehensive devnet, testnet or mainnet acceptance. This profile does not certify
crash durability, previous-version upgrades, multi-peer sharing, every platform,
or distributed/network readiness.

Promotion requires all versions to exist with matching integrity before its first
tag update. It then reads every package's dist-tags and plans only the tags not on
the version yet, reporting how many already are. Only after those reads does it
ask for the one-time code, so the code is fresh when the writes start; it asks in
a terminal, unless `--otp` or `NPM_CONFIG_OTP` supplies one. npm runs with stdin
closed, so it cannot fall back to its web authentication prompt, and receives the
code in its environment, never its arguments. The first write goes alone, so a
stale or mistyped code is refused once; then eight packages are written at a time,
each package's tags in sequence (two writes to one package's dist-tags at once can
fail with E409 Conflict). On a stale code (EOTP) or a rate limit (E429) no new write
starts, and the command reports what moved and what to do: take a fresh code, or
wait about ten minutes. It then reads the registry again and lists every tag still
not on the version, because npm has accepted tag writes before that never showed.

Staging and promotion both recheck package and evidence bytes immediately before
their first write. Cross-package changes are **not atomic**: failures report exact
completed/reused packages and tags, and re-running promotion after the complete
integrity preflight moves only the tags still missing. Dry-run performs reads only,
asks for no code and never prints OTPs or registry credentials. The supported
wrapper cannot prevent a credential holder bypassing it with direct npm commands.

### 6c) Create the GitHub Release (manual)

The staging workflow does not create the GitHub Release, so make it by hand from the signed tag. **This section owns GitHub Release note generation.** The notes are the matching `CHANGELOG.md` section copied *verbatim* — including its `### Upgrading from <PRIOR>` matrix, if §10 put one there — with only fixed metadata added around it. Do not reword, reorder, or drop bullets while assembling; if the notes need to say something the CHANGELOG does not, fix the CHANGELOG first so the two cannot drift.

Assemble `notes.md` as:

1. A `# DKG vX.Y.Z` title line.
2. The CHANGELOG section body verbatim, minus its own `## [X.Y.Z] - DATE` heading.
3. An npm + channel line directly under the theme paragraph: ``**npm:** `@origintrail-official/dkg@X.Y.Z` — dist-tags `latest`, `testnet`, `mainnet``, naming only the tags this release actually moved.
4. A closing `**Full changelog:** https://github.com/OriginTrail/dkg/compare/vPREV...vX.Y.Z` link.

```bash
gh release create vX.Y.Z --repo OriginTrail/dkg --verify-tag \
  --title vX.Y.Z --notes-file <notes.md> --latest
```

Use `--latest=false` when back-filling an older version so it doesn't steal the "Latest" badge. MarkItDown binaries are not attached by this manual process; the published `@origintrail-official/dkg` postinstall downloads them best-effort, so `npm i` is unaffected if they're absent.

### 6d) Verify and smoke test

```bash
pnpm release:verify-published --bundle "$BUNDLE" --commit "$COMMIT" --version "$VERSION" --profile installed-local-rdf-v1 --tags latest,mainnet
# prerelease example:
pnpm release:verify-published --bundle "$BUNDLE" --commit "$COMMIT" --version "$VERSION" --profile installed-local-rdf-v1 --tags canary,testnet
gh release view vX.Y.Z --repo OriginTrail/dkg
```

After the `mainnet` dist-tag moves, update at least one mainnet node, execute the mainnet smoke test, and validate `/api/status` reports the expected version, commit, dist-tag, and package build metadata.

### 6e) Update the MCP Registry listing

`@origintrail-official/dkg-mcp` is listed in the official MCP Registry as `io.github.OriginTrail/dkg` from the root `server.json`. Glama and PulseMCP read the listing from there. After a release is on npm and promoted to the `latest` dist-tag, run the **Publish to MCP Registry** workflow from `main` and enter the released `@origintrail-official/dkg-mcp` version, for example `10.2.3`:

```bash
gh workflow run publish-mcp-registry.yml --repo OriginTrail/dkg --ref main -f version=X.Y.Z
# The run takes a few seconds to appear. Check that this is the one you started.
gh run list --repo OriginTrail/dkg --workflow publish-mcp-registry.yml --event workflow_dispatch --limit 3
```

With that run's ID, wait for it and then look up the exact version. The lookup runs only if the run succeeded, and fails if that version isn't listed, even when an older one is:

```bash
gh run watch RUN_ID --repo OriginTrail/dkg --exit-status \
  && curl -fsS "https://registry.modelcontextprotocol.io/v0/servers/io.github.OriginTrail%2Fdkg/versions/X.Y.Z"
```

The run writes that version into every version field of the listing (`packages/mcp-dkg/scripts/mcp-registry/render.mjs`), so `server.json` in the repository needs no edit per release. Only exact versions are accepted, not dist-tags. A run started from any other branch than `main` fails without publishing. The `validate` job renders the listing once, validates it and saves it as an artifact. The `smoke` job checks that the version is on npm `latest` (a canary-only version stops here), waits for it on npm and checks that `npx` starts the package the listing names, with no DKG node, using the MCP SDK client. It has no OIDC permission. The `publish` job then signs in with GitHub Actions OIDC, checks npm `latest` again and makes one attempt to publish that exact file. If the registry can't see the npm version yet, rerun the job. It installs nothing and runs no npm code. A rerun for a version that is already listed with the same content succeeds. The listing artifact is kept 30 days, so a failed `publish` job can be rerun on its own within that time. After that, run the workflow again. The first listing needs a release that includes the `dkg-mcp` entrypoint fix: 10.2.2 and earlier exit without starting when launched through `npx` on Linux and macOS.

## 7) Node update policy

- Stable cohort:
  - follow stable tags/branch
  - `allowPrerelease=false`
- Canary cohort:
  - allowed to run canary/beta/rc versions
  - `allowPrerelease=true`

Update commands:

```bash
dkg update --check
dkg update 10.0.0-canary.1 --check
dkg update 10.0.0-canary.1 --allow-prerelease
```

Tag verification:

- Default for tag updates is verify-on.
- For local/dev unsigned tags only, use:

```bash
dkg update 10.0.0-canary.1 --allow-prerelease --no-verify-tag
```

## 8) Post-update verification

Git-based blue-green updates run runtime packages and the Node UI static bundle as separate timed build steps, then verify `packages/node-ui/dist-ui/index.html` before activation. `build:runtime` remains a UI-inclusive compatibility wrapper so nodes updating from an older updater still prepare the UI through the target ref's build script.

> **Note on EVM contracts**: nodes never run `hardhat compile` during install or auto-update. The committed `packages/evm-module/abi/*.json` files are the runtime contract surface (consumed by `packages/chain` via `require()`). The `abi-freshness` CI job (`.github/workflows/ci.yml`) blocks any PR that changes Solidity sources without committing the regenerated ABIs, so by the time a tag exists on `main` the committed ABIs are guaranteed to match. **Release implication**: when contract source changes are part of a release, the contributor MUST regenerate ABIs (`pnpm --filter @origintrail-official/dkg-evm-module build && git add packages/evm-module/abi/`) and commit them with the source change. CI enforces this; releases cut from `main` cannot ship with stale ABIs.

After each update:

```bash
readlink "$DKG_HOME/releases/current"
cat "$DKG_HOME/releases/active"
cat "$DKG_HOME/.current-commit"
cat "$DKG_HOME/.current-version"
test ! -f "$DKG_HOME/.update-pending.json" && echo "pending state cleared"
SLOT="$(readlink -f "$DKG_HOME/releases/current")"
test -f "$SLOT/packages/node-ui/dist-ui/index.html" && echo "Node UI static bundle ready"
```

### 8a) Watch the rollout

A node can pass the checks above within minutes and still need more than an hour to catch up, so keep watching a mainnet rollout until it settles.

All of these checks are read-only:

- **When to check.** At about 20 min, 45 min and 2 h after the first node updates.
- **What to check.** On every node: version and commit, restarts and out-of-memory kills, errors since the update, the memory trend, and the catch-up counters from #2063 once they exist.
- **How to read trends.** Judge them on full 10-minute windows over at least 30 minutes. Catch-up noise can ease and then peak again, so one quiet window doesn't mean it has ended.
- **Rotated logs.** Read rotated log files too. Heavy logging can rotate a log within hours and hide the update line.
- **Lines that are normal during catch-up.** On their own, these don't point to a regression, and they stop when catch-up ends:
  - `Deferring durable sync at CG <graph> due to local backpressure`, or a `Sync backpressure rejected` summary: the graph waits for a free sync slot.
  - `Network identity probe for <peer> failed retryably`: recovery asked a peer it can't reach and moves on to other peers.
  - `Poll lane collectionUpdates` with `Store scheduler queue wait timeout`, a few per node: the lane scans that range again on a later poll.
- **When it's settled.** Call the rollout settled at 2 h, or later if a node is still catching up. Treat anything else these checks find, or one of these lines that continues after catch-up has ended, as a possible regression (§9 covers rollback).

## 9) Rollback

If issues are detected:

```bash
dkg rollback
readlink "$DKG_HOME/releases/current"
cat "$DKG_HOME/releases/active"
```

Then start node again:

```bash
dkg start
```

## 10) Builder upgrade guides (per release)

Every breaking or builder-impacting release ships upgrade guidance alongside the CHANGELOG entry. Scale the artifact to the migration:

This section defines **when** upgrade guidance is required and **where it is written**. §6c owns how it reaches the GitHub Release: it copies the matching CHANGELOG section verbatim, so anything placed in that section ships to builders automatically and the two cannot drift.

**Small migrations (a handful of discrete changes) — default.** Put an `### Upgrading from <PRIOR>` section directly in the release's `CHANGELOG.md` entry, immediately after the theme paragraph, as a `Change | Impact | Action` matrix. No standalone document is required.

**Large migrations (mass renames, contract/ABI changes, economic changes).** Write a standalone guide at `docs/release-notes/<version>.md` (e.g. `docs/release-notes/v10-1-0.md`) and link it from the `### Upgrading from <PRIOR>` section. One file per release, never a growing shared file: shipped notes are immutable, per-release files stay directly linkable from the CHANGELOG and the GitHub Release, and they do not conflict on every release. A good standalone guide:

- Opens with an agent-prompt template builders can paste into Cursor / Claude Code / Codex CLI / any AGENTS.md-honouring tool to drive the migration end-to-end.
- Includes a breaking-change matrix at the top so a reader can grep for what affects them in 30 seconds.
- Provides mechanical search-and-replace tables for the TS and Solidity surfaces (sed / git-grep examples are fine — most rename work is regex-shaped).
- Documents every economic / contract / wire-format change a downstream caller could trip on, with concrete `tokenAmount`, ABI, and Hub-registration steps.
- Cross-links the relevant `CHANGELOG.md` section for per-PR detail.

**Keep release notes out of GitBook.** GitBook syncs the `docs/` tree and builds its navigation from `docs/SUMMARY.md`, so a file under `docs/` that is **not** listed in `SUMMARY.md` is not published. `docs/release-notes/` must stay unlisted, matching `docs/reports/`, `docs/rfcs/`, and `docs/adr/`, which already live in `docs/` outside the navigation. Do not add a `SUMMARY.md` entry when adding a release-notes file.

This document is the authoritative release runbook. Superseded V9-era material — the old `RELEASE.md` runbook and the rc-line `UPGRADE_RC11_TO_*.md` guides — is retained under `docs/archive/internal/` for history only and should not be followed or extended.

## 11) Promotion policy

Required progression:

1. Merge release-bound PRs to `main` only after review feedback and CI failures are resolved.
2. Run the comprehensive devnet test suite on `main`.
3. Publish a canary/prerelease to `testnet` and pass the testnet smoke test.
4. Publish/promote the stable version to `mainnet` only after the testnet smoke test passes.
5. Run the mainnet smoke test and final package/channel validation (`pnpm release:verify-published ...`).

### Builder documentation release checks

Run the [documentation checks and released-package smoke](scripts/docs/README.md) for the release candidate. Refresh `scripts/docs/capabilities.json`, including source-only features becoming available. Verify the representative builder and agent workflows and record any unexecuted checks explicitly. After the normal reviewed promotion, verify GitBook navigation and `llms.txt`; a repo merge alone is not proof that the site updated. Keep validation reports out of `docs/SUMMARY.md`.
