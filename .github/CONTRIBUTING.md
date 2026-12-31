# Contributing to OriginTrail DKG V10

Thank you for your interest in contributing to the OriginTrail Decentralized Knowledge Graph!

## Getting Started

1. Fork this repository and clone your fork.
2. Install dependencies:
   ```bash
   pnpm install
   ```
3. Build all packages:
   ```bash
   pnpm build
   ```
4. Run tests:
   ```bash
   pnpm test
   ```

## Run a development node

Use the version of pnpm in [package.json](../package.json) and a [supported Node.js release](../docs/use-dkg/updates-and-rollback.md#nodejs-security-releases). After building, run `pnpm dkg --help` from the repository. Without `DKG_HOME`, a checkout uses `~/.dkg-dev/` only while the installed CLI's `~/.dkg/` has no config. If `~/.dkg/config.json` or `~/.dkg/config.yaml` exists, the checkout opens the installed node's home and its store. Set a `DKG_HOME` for this checkout before the first `pnpm dkg init` or `pnpm dkg start`:

```bash
export DKG_HOME="$HOME/.dkg-dev-my-checkout"
```

Update the checkout and rebuild it through pnpm. The packaged `dkg update` flow is disabled in this mode.

### Before switching checkouts

Worktrees share the development home by default. A change to the network's `chainResetMarker` can clear data on startup. Stop writers and back up the active backend before switching markers. Use a separate `DKG_HOME` for each checkout and check where its store actually lives.

| Backend | Isolation and recovery |
| --- | --- |
| Embedded Oxigraph | Give each checkout its own store file. If the reset renamed the development home's `store.nq`, look there for `store.nq.pre-wipe-*`. A custom file path needs its own backup. |
| Managed Oxigraph server | Use a separate RocksDB directory for each home. Check any explicit `store.options.location`. The reset clears graphs through the server's update endpoint. Restore from a backup of the managed store. |
| External SPARQL store | Configure distinct endpoints or namespaces, including the update URL. Two homes can still write to the same graphs. Back up the namespace using the backend's tools. A reset can clear a DKG-managed namespace or remove DKG graphs in a shared store. |

The `store.nq` snapshots cover only that file. For intentional development reuse, review the [reset logic](../packages/cli/src/daemon/chain-reset-wipe.ts) before setting `DKG_SKIP_CHAIN_RESET_WIPE=1`. The override leaves the old marker in place. A subsequent start without it can still trigger the reset.

## Development Workflow

- Day-to-day work is merged to **`testnet-canary`** via pull requests, not to `main`.
  `testnet-canary` is promoted to `main` in periodic release PRs (see
  [Promoting `testnet-canary` to `main`](#promoting-testnet-canary-to-main)).
- All PRs must pass CI checks (build + tests) before merging.
- We use [Conventional Commits](https://www.conventionalcommits.org/) style messages:
  - `feat:` for new features
  - `fix:` for bug fixes
  - `docs:` for documentation changes
  - `refactor:` for code changes that neither fix bugs nor add features
  - `test:` for adding or updating tests
  - `chore:` for tooling, CI, or dependency changes

## Source file size

Run `pnpm check:file-size` before opening a source change. New handwritten
`packages/*/src` TypeScript files are limited to 800 lines. Existing oversized
files have exact budgets in `scripts/file-size-baseline.json`; extract code
before adding a responsibility that would exceed a budget. Tests, generated
bindings, declarations, and build output are excluded.

After an extraction, run `pnpm check:file-size --write` to lower the recorded
budgets. This command refuses growth and new oversized files once the baseline
exists. The same check runs with the other audits in CI.

## Pull Request Process

1. Create a feature branch from `testnet-canary`:
   ```bash
   git fetch origin
   git checkout -b feat/your-feature origin/testnet-canary
   ```
2. Make your changes, ensuring tests pass locally.
3. Push and open a pull request against `testnet-canary`.
4. Fill in the PR template describing your changes.
5. Wait for at least one approval from a maintainer.

Keeping a long-lived branch current: **merge `testnet-canary` in, do not rebase.**
Rebasing re-anchors the commits a review was written against and orphans the
existing review threads.

```bash
git merge origin/testnet-canary
```

A branch that GitHub reports as `MERGEABLE / CLEAN` is only free of *textual*
conflicts. If its checks last ran hundreds of commits ago, they say nothing
about whether it still works — merge the base in and let CI re-run before
trusting a green tick.

## Promoting `testnet-canary` to `main`

`main` is the repository's default branch, and **GitHub only honours closing
keywords on a merge into the default branch.** A `Closes #123` in a PR that
targets `testnet-canary` therefore never fires: the fix ships, the issue stays
open, and nothing closes it retroactively when `testnet-canary` is later
promoted.

Left unattended this silently accumulates finished-but-open issues, which is
indistinguishable from a backlog of real bugs.

So the promotion PR body **must restate the closing keywords** for everything in
the promoted range. Generate the block with:

```bash
git fetch origin
pnpm run promotion:closes
```

Paste the output into the promotion PR description.

Only issues that are still open are listed, so re-running it is safe. Any
GitHub lookup failure — auth, rate limit, network — aborts with a non-zero exit
rather than printing a short block that looks complete. Pass an explicit range
as `node scripts/promotion-closes.mjs <base> <head>` to preview an older
promotion.

If a promotion has already merged without the block, close those issues by hand
and link the PR that fixed them.

## Monorepo Structure

This is a pnpm + Turborepo monorepo. Key commands:

```bash
pnpm build                          # Build all packages and the Node UI bundle
pnpm run build:packages             # Build workspace package outputs only; skips the Node UI bundle
pnpm run build -- --filter <pkg>    # Pass Turbo args through without the full Node UI bundle
pnpm test                           # Test all packages
pnpm --filter @origintrail-official/dkg-core test   # Test a specific package
```

See the [package guide](../docs/references/packages.md) for package documentation and [benchmarks](../bench/README.md) for performance tests.

## Reporting Bugs

Include the following details when you [open a GitHub issue](https://github.com/OriginTrail/dkg/issues/new/choose).

- A clear title and description.
- Steps to reproduce.
- Expected vs actual behavior.
- Node version, OS, and DKG version (`dkg status`).

## Security Vulnerabilities

Please do **not** open public issues for security vulnerabilities. Instead, follow the [Security Policy](https://github.com/OriginTrail/dkg/security/policy).

## Code of Conduct

By participating in this project, you agree to abide by the [Code of Conduct](https://github.com/OriginTrail/dkg/blob/main/.github/CODE_OF_CONDUCT.md).

## License

By contributing, you agree that your contributions will be licensed under the [Apache License 2.0](https://github.com/OriginTrail/dkg/blob/main/LICENSE).

## Public documentation

For a feature or integration change, follow [Documentation maintenance](../scripts/docs/README.md). Update the public guide, relevant agent procedure, capability/release status, and operational contract together. Run `node scripts/docs/check.mjs` with Node.js 22.13+; record any runtime validation separately from source review.

### Investigation material

Keep machine-specific working plans and raw operational evidence in ignored local
storage, such as `.ai/`. Public commits, PR descriptions and issue comments should
contain sanitized findings and reproducible methods. Omit personal filesystem
paths, internal hostnames, real peer identifiers, private network/access details
and deployment-specific resource limits unless explicitly approved for publication.

Review every commit being published as well as the final diff. Deleting a file in
a later commit does not remove its earlier contents from Git history. Correcting
already-published history requires separate coordination with maintainers.
