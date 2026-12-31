# Released guide validation — 22 December 2026

Scope: the four features listed as "released, not validated" in `scripts/docs/capabilities.json`. Each guide was followed on the published package. No funding, on-chain publication or private credentials were involved.

## Environment

- Published npm package: `@origintrail-official/dkg@10.2.2`, installed into an isolated local prefix.
- Windows 11, Node.js 22.23.4, the default Oxigraph store.
- Two dedicated temporary Edge node homes on loopback ports 19341 and 19342, testnet configuration, no funded wallet, auto-update disabled.
- `scripts/docs/smoke.mjs` runs the CLI with `execFileSync`, which can't start a `.cmd` shim on Windows. The run used a scratch copy that starts `dist/cli.js` through Node instead. The checks were otherwise unchanged.

## Baseline smoke

The released-package smoke passed with `--allow-write --share`: 20 CLI help surfaces, offline OKF mapping, five WM triples, reads from fresh client processes, seal and local share, and a repeat share returning the original operation with zero promoted triples.

## Shared-memory restart readiness

Guide: [Publish & Query](../use-dkg/publish-and-query.md), "Reads immediately after restart".

- Before restart, a shared-working-memory query on the smoke graph returned its five rows.
- After `dkg stop` and `dkg start`, the query was repeated every 150 ms until the API answered. The first answer, 27 seconds after the restart began, was HTTP 200 with all five rows.
- The `503 CONTEXT_GRAPH_READ_AUTHORITY_UNAVAILABLE` window wasn't hit in this run, so the `Retry-After: 3` response wasn't observed. Regression tests cover that response.

## Ordinary share observation recovery

Guide: [Knowledge Asset lifecycle](../use-dkg/knowledge-asset-lifecycle.md), "Ordinary share observation recovery".

Three runs wrote three triples to a new Knowledge Asset, started an ordinary share and force-killed the daemon worker. The supervisor started a new worker each time.

- Killed 250 ms after the share request (the share had already answered): after restart, SWM held the three triples, WM was empty, and two retries returned the same share operation with zero promoted triples.
- Killed 40 ms after the share request (the caller got no answer): the same result. SWM held the three triples once, and retries returned the committed operation without promoting again.
- No chain transaction was sent during recovery. The node logged no recovery warning for signing, authority or storage.
- Not covered: a live-network campaign, a downgrade with pending version-2 records, and corrupt evidence.

## Single-job queue cleanup

Guide: [Async publisher wallets](../use-dkg/async-publisher-wallets.md), "Clearing finished jobs".

- `dkg publisher clear-job` for an unknown ID printed `already_absent` and exited 0. `POST /api/publisher/clear-job` returned `{"outcome":"already_absent"}`, and HTTP 401 without the token.
- With a throwaway, unfunded publisher wallet, `dkg publisher publish-async` produced a real job that failed. `clear-job` printed `cleared` and exited 0, a second call printed `already_absent`, and `dkg publisher stats` went from one failed job to none.
- Clearing a job that hadn't finished returned HTTP 409 with `"reason":"nonterminal"`.
- With the daemon running but its API unreachable, `cancel`, `clear` and `jobs` printed `Refusing to run "dkg publisher <command>" offline` with the daemon's PID and exited 1. `clear-job` didn't open the store and exited 1.
- Not covered: removing a held job with `--allow-pending-transaction`, which needs a broadcast transaction and so a funded wallet.

## External signer

Guide: [External signer](../use-dkg/external-signer.md).

A local test signer served the `eth` JSON-RPC methods over HTTP with two random, unfunded keys and a bearer token from `authTokenFile`. The node used one key as payer and the other as `author.address`.

- At start, the node logged the signer endpoint and its payer and author accounts, created no `wallets.json`, and registered the default author as its self-sovereign default agent. The signer received `eth_accounts`, `eth_signTypedData_v4` and `eth_sign`.
- `dkg wallet` listed no admin key, the payer account with balances, and the default author.
- `POST /api/agent/register` with the author address returned an agent token in `self-sovereign` mode. With the payer address it was refused: payer accounts cannot be agents.
- The node refused to start with `publisher.enabled: true`, with `nodeRole: "core"`, and with an unreachable signer (`Remote signer … is unavailable for eth_accounts`), each with a specific FATAL message.
- Not covered: a funded publish or update signed through the signer, the `clef` dialect, a unix socket, and a Publishing Conviction Account.

## Clean-up

The test daemons and the test signer were stopped after testing. Their homes stay in a temporary directory for inspection. No funding or on-chain publication was performed.
