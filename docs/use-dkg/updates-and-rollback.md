---
status: current
version: v10
audience: human+agent
doc_type: how-to
description: "Update a DKG node, go back to the previous version safely, and see what to check before you move from one release to the next."
---

# Updates and Rollback

> **Tip:** point the node at a **reliable chain RPC** before updating — public
> endpoints rate-limit and can silently stall publishing.

## Check before updating

```sh
dkg --version
dkg status
dkg update --check
```

1. Note the version you run now.
2. Read "Before you update" in the [release notes](https://github.com/OriginTrail/dkg/releases) of the new version and of those in between.
3. Let long imports and publisher jobs finish.
4. Back up the node: its home folder (`~/.dkg` or `DKG_HOME`), and the store if it lives somewhere else. Stop the node while you copy.

### Moving to 10.2

- Check the [Node.js release](#nodejs-security-releases) on each host.
- If a web page of your own changes data through the node's API, add its origin to `corsOrigins`. See [Browser access](../references/api.md#browser-access-and-authentication).
- `"autoUpdate": false` in `config.json` turns automatic updates off from 10.2.1. Earlier releases ignored it.
- If the node buys in the Marketplace, read [what to do before you go back](#marketplace-plans-when-you-go-back) to a release before 10.2.0.

## Install and verify

```sh
dkg update
dkg start
dkg status
```

`dkg update` installs the new version and stops the node; `dkg start` starts it again. Check the version, network and store in `dkg status`, then repeat a query you know the answer to.

### When `dkg update` can't update the node

A node that was set up from source, for example by the old install script, can't use `dkg update`. It says so and prints the commands to run. Earlier releases answer that a manual git-based update is not supported. The commands for an Edge Node are:

```sh
npm install -g @origintrail-official/dkg@<version>
dkg stop
dkg start
```

A Core Node starts from its release slot, so it needs the new version there too:

```sh
npm install -g @origintrail-official/dkg@<version>
dkg update <version>
dkg start
```

The old install script also put a `dkg` launcher in `~/.local/bin`. If your shell finds that one first, set it aside before you install, and run `hash -r` after:

```sh
mv ~/.local/bin/dkg ~/.local/bin/dkg.old
```

If a service such as systemd or pm2 starts your node with that file, put the path that `which dkg` prints after the install into its start command. Otherwise the node doesn't come back after a reboot.

In a source checkout, use `git pull && pnpm install && pnpm build` instead, then `dkg stop` and `dkg start`.

If the node or an integration doesn't start, run `dkg doctor` and check [Troubleshooting](troubleshooting.md) before you roll back. If an MCP client lost its connection, `dkg mcp setup --force` writes the entries of all detected clients again. Add `--dry-run` to see the changes first.

## Rolling back

`dkg rollback` returns the node to the version it ran before the last update:

1. It checks that the local stores can be given back in a form the older version
   opens. If they cannot, it stops here and changes nothing.
2. It stops the daemon.
3. It readies the stores for the older version (see below).
4. It switches versions: an Edge reinstalls the previous npm release, a Core
   flips to the other blue-green slot.

If the node buys in the Marketplace and goes back to a release before
10.2.0, [turn buying off](#marketplace-plans-when-you-go-back) before you start it.

Then start the node with `dkg start`. If the reinstall fails, the daemon stays
stopped on the current version; `dkg start` starts it again.

If a service manager restarts the node by itself (for example systemd with
`Restart=always`), stop the service first, run `dkg rollback`, then start the
service. While `dkg rollback` readies the stores it holds them, so a node the
service manager starts in that window fails to open them instead of changing
them.

### Stores that a newer version migrated

A release can move a local store to a newer schema that older releases refuse.
`dkg rollback` gives such a store back in the older form:

- 10.0.26 moves the RFC-64 inventory database
  (`rfc64-sync/inventory-v1.sqlite3`) to schema v6. Releases from 10.0.17 to
  10.0.25 open schema v5 at most and stop at start-up on schema v6.
- A local author inventory that grows beyond the v1 envelope limit persists a
  signed V2 head. The current rollback targets, including 10.1.3, only read v1
  heads. After the first V2 write, an attempted rollback refuses while that
  head persists, even if the SQLite schema version matches or a pre-migration
  copy exists. Keep the complete inventory with a qualified reader. Before a
  V2 head exists, normal store rollback rules apply.

- `dkg rollback` lowers the database from v6 to v5. Schema v6 adds only the
  retry history of private placement repairs, which 10.0.25 does not use, so
  every row 10.0.25 reads is kept, including those written after the update.
- Before migrating, 10.0.26 keeps a copy of the database as it was. The name
  says the schema the copy holds and the one the migration moves to, for
  example `rfc64-sync/inventory-v1.schema-v5-to-v6.pre-migration.sqlite3`. A
  node keeps one such copy per store, and the next migration replaces it; a
  migration that stopped part-way keeps its first copy. Migrating needs free
  disk space for the copy, twice the database's write-ahead log and 64 MiB;
  with less, the node stops at start-up and says so, and the database stays
  as it was.
- If the database is not exactly the v6 schema, `dkg rollback` restores that
  copy instead and keeps the replaced database next to it as
  `rfc64-sync/inventory-v1.schema-v6.before-rollback.sqlite3`. The restored
  copy lacks what the node recorded after the update.
- If neither works, `dkg rollback` refuses, names the database and its schema,
  and changes nothing.

10.1.4 keeps the marketplace buyer's access keys, nonce counters and calls in
one ledger, `marketplace/buyer-ledger.jsonl`, in place of the three journals
earlier releases keep there (`access-keys.jsonl`, `buyer-nonces.jsonl` and
`buyer-receipts.jsonl`). It reads them once, at its first start, and leaves
them as they are.

- `dkg rollback` to an earlier release writes the ledger's state back to the
  three journals: each key with what it has spent and whether it is revoked,
  the last nonce each counter took, and the calls whose epoch is not final
  yet. It keeps the ledger as `marketplace/buyer-ledger.before-rollback.jsonl`,
  and the next update reads the journals again.
- If the journals changed after 10.1.4 read them, `dkg rollback` refuses,
  names the files and changes nothing. This happens when an earlier release
  ran on them after the update without `dkg rollback`.

To install an older version by hand, for example with
`npm install -g @origintrail-official/dkg@<version>` or by switching a git
checkout, stop the node and ready its stores first:

```bash
dkg rollback --stores-for 10.0.25
```

This only readies the stores. It does not switch versions.

### Publisher jobs that failed on 10.0.26

10.0.26 records a cause with each publish job that fails before its
transaction is sent, and a new failure code, `validation_unknown`. 10.0.25
cannot read these job records: it leaves them out of job lists, answers an
error when asked for one by id, and refuses to publish the same Knowledge Asset
to Verified Memory again while such a record exists. Before rolling back, clear
the failed jobs you no longer need:

```bash
dkg publisher clear failed
```

It keeps failed jobs that may still have a transaction on chain.

### Marketplace plans when you go back

Releases before 10.2.0 don't know two parts of a plan:

- **Its first epoch.** When an older version starts, it can pay for the running
  epoch at once, even if you saved the plan for the next one. To prevent that,
  set `marketplace.enabled` to `false` in `config.json` while the node is
  stopped, before you start the older version. If a service manager starts the
  node by itself, change the setting after you stop the service and before you
  run `dkg rollback`. Turn buying on again only when you want the node to pay
  for the running epoch.
- **Its limit for automatic top-ups, `topUpLimit`.** Older versions make no
  automatic top-ups: each service gets its monthly amount, and a budget that
  runs out waits for a top-up you send, or for the next epoch. A plan that an
  older version saves has no limit, so after you update again it gets the
  default, `1`. If you had turned automatic top-ups off with `topUpLimit: 0`,
  save it again.

See [Paying for Marketplace Services](marketplace-buying.md).

## Updating from 10.0.27

10.1.0 needs no new setting. A node that does not opt in to the marketplace
gets no store migration or schema change, and its `config.json` works as it
is.

- **The NeuroSymbolic Marketplace is available on testnet.** Its contracts
  are deployed on Base Sepolia, and a node opts in through `config.json`:
  - Buying: set `marketplace.enabled` to `true`. The node then buys
    inference through its OpenAI-compatible gateway under
    `/api/marketplace/v1`, which takes `dkgmk_` access keys.
  - Selling: set `marketplace.seller.enabled` to `true` and configure an
    inference backend for each service under `marketplace.seller.services`.
    A seller serves only while its node is a Core Node.
  - Sellers publish their offers to the Verifiable Memory of the
    Marketplace Context Graph, and buyers read them there. Publishing an
    offer is a publish on chain and costs TRAC; until an offer is listed,
    its offering's `listing` in `GET /api/marketplace/seller` says why. A
    testnet node uses the testnet Marketplace Context Graph,
    `testnet-marketplace`, by default; set `marketplace.contextGraphId`
    only to use another graph.
  - With both unset, the node starts no marketplace work, and the
    `/api/marketplace` routes answer that the marketplace is off.
  - 10.1.0 was a testnet release. The marketplace contracts have since been
    deployed on Base and Gnosis mainnet: see
    [where it's available](marketplace-buying.md#availability-by-network).
- **What the marketplace does when it is busy or fails to start.**
  - A busy gateway answers with a `Retry-After` header: 429 `budget_busy`
    when too many calls wait on one service, or 503 `gateway_busy` when the
    gateway holds as many calls as it takes. A client should wait that long
    and try again.
  - Subscription top-ups are idempotent per key. A top-up that carries an
    `idempotencyKey` is sent at most once for that key, and a repeat gets
    the first answer, also after a restart.
  - If buying or selling fails to start, that part stays off and the node
    keeps running. The log says why.
- **The node UI has a new look,** with a Marketplace section in its
  sidebar.
- **Marketplace seller names and RPC diagnostics.**
  Consumer vocabulary version 7 adds `profileStorage.getName`. Version 8 adds
  `cgStorage.getContextGraph:cgAuth.listedJoin`,
  `kas.getMerkleRootAuthorByIndex` and four reads that were counted as `other`:
  `chronos.startTime`, `chronos.epochLength`,
  `authorityProjection.absentNameHead` and
  `authorityProjection.absentNameAnchor`. Version 9 adds
  `queryInferenceSettlement.queryInferenceStorage` and
  `queryInferenceSettlement.verifyCanonical`. Refresh clients
  that validate the exact vocabulary. Names are optional display text and
  may be shared by different sellers. Keep using the numeric identity for
  routing and accounting.

- **RPC usage diagnostics report vocabulary version 4.**
  `GET /api/diagnostics/rpc-usage` reports `consumerVocabularyVersion` 4,
  which adds the marketplace's contract lookups and views to its consumer
  labels. A tool that reads the snapshot and pins those labels should
  accept version 4.
- **A new optional setting for new Edges, `publicSnapshotBootstrap`.** It
  sets up the experimental public snapshot bootstrap for a new Edge and
  refuses a data directory that is already in use, so it does not affect a
  node that updates. Leave it unset unless you are setting up a new Edge
  this way.
- **A new optional setting for nodes with a remote signer,
  `chain.signer.nodeHeldAuthor`.** It is off by default. With it on, the
  node's own agent keys author, and the remote signer signs payer
  transactions only; see
  [Authors held on the node](external-signer.md#authors-held-on-the-node).

Going back to 10.0.27 works with `dkg rollback`. No store moves to a new
schema in 10.1.0, so `dkg rollback` leaves the stores as they are. 10.0.27
ignores the `marketplace` block in `config.json` and the `marketplace`
folder in the node's data directory. On a node that sells, run
`dkg marketplace seller land` before you roll back: a seller's receipts
land only during their epoch. 10.0.27 refuses `chain.signer.nodeHeldAuthor`
as an unknown setting and does not start with it, so remove it from
`config.json` before you roll back.

## Updating from 10.0.26

The first release after 10.0.26 changes two things to check before you update.

- **Finished-job cleanup ships for evaluation, off by default.** Leave it off
  on production nodes until a later release says it is ready. 10.0.26 ignores
  the `queueRetention` block of `config.json`; the new release reads it. A mode
  already set there starts that cleanup at the first start. A wrong value or an
  unknown key stops the daemon from starting. See
  [Clean up finished jobs](async-queue-operations.md#clean-up-finished-jobs).
- **The async queues get store slots of their own.** This is on by default
  for Blazegraph and managed Oxigraph stores on hosts with more than 2 CPUs,
  and off for other backends, including `sparql-http`, and on hosts with 2 CPUs
  or fewer. The embedded store never uses it. Nodes set up with `dkg init` use
  managed Oxigraph. If share or publish jobs
  get slower after the update, turn it off and restart: see
  [Store control path](async-queue-operations.md#store-control-path). The
  daemon logs `Store control path: on (...)` or `off (...)` once at start.

Going back to 10.0.26 works with `dkg rollback`. The newer release keeps a
publication that is confirmed on chain, but whose catalog step it has not
stored yet, as a confirmed catalog placement, and 10.0.26 does not start on an
inventory database that holds one. `dkg rollback` removes these placements
first and names the assets; 10.0.26 does not finish their catalog step. Before
you start 10.0.26 that you installed by hand, run
`dkg rollback --stores-for 10.0.26` with the newer release.

## Node.js security releases

Run every node on Node.js 22.24.0, 24.24.0 or 26.15.0, or a later release on
the same line. These are the
[Node.js security releases of 9 December 2026](https://nodejs.org/en/blog/vulnerability/december-2026-security-releases),
and they include the fixes of the earlier security releases on their line.
`dkg start` and `dkg doctor` warn when a node runs an older release. The 23
and 25 lines get no fixes: move to 22, 24 or 26. A running node keeps the
Node.js it started with, so restart it after the upgrade.

On a host that installs Node.js from NodeSource packages:

```bash
node --version
sudo apt-get update && sudo apt-get install --only-upgrade nodejs
node --version
```

Then restart the node: `dkg stop` and `dkg start`, or restart the service that
runs it. `dkg status` shows the Node.js release the running daemon uses on its
`Runtime:` line.

The earlier Node.js security releases of 21 October 2026 (22.23.4, 24.22.1 and
26.12.1) fixed CVE-2026-111497, an out-of-bounds write in the Brotli decoder
that Node.js bundles. From 10.0.26 a node also refuses Brotli-encoded responses
on its outbound HTTP requests. That is defence in depth and does not replace
the upgrade.
