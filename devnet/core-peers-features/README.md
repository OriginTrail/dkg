# core-peers-features — devnet validation

End-to-end devnet gate for the chain-driven VM reconciliation effort
("full Telegram on top of chain"): Phases **B / C / D / E / F**.

## What it proves

| Phase | Assertion |
|-------|-----------|
| **F** | Every node serves `/api/replication/{summary,per-cg,timeline,cursors,events}` backed by the V19 `replication_events` table. |
| **B + E** | A public publish drives the reconciler: a core's per-CG contiguous watermark moves past where it stood before, and telemetry for that very KA is stored and appears in `daemon.log` as `chain-promote`. |
| **D (recording)** | A core that signs a StorageACK for a public CG marks it `coreHosted` (cursor inspector Role = `host`) without subscribing, on a graph the suite creates itself. |
| **D (fill-the-gap)** | That core, taken **offline during a publish**, still hosts the graph after its restart, still without a subscription, and fills its own gap from chain: a `core-fill` replication event newer than the restart, and the missed text in its verifiable-memory. |
| **D (proof)** | The same core then proves that very asset on chain, in a proof period that began after the fill. The asset is about 64 KB, so that the contract draws it often. |
| **C** | With the additive, unsigned `sinceBatchId` hint in place, a publish still reaches another core and an edge with its exact text. (Its responder/envelope behaviour is unit-pinned in `packages/agent/test/sync-{responder,envelope}-cursor.test.ts`; it has no active production caller yet, so it isn't independently triggerable on devnet.) |
| **Shares (kept)** | An Edge shares into a sub-graph while no Core hosts the graph yet: three Cores refuse, and Core 3, stopped for about 16 s, never answers. The author keeps the share. A publish then makes the Cores hosts, and Core 3 takes the kept share more than five minutes after it was made, when a repeat of the first send would be too old. The next two come directly. |
| **Shares (retried)** | An Edge shares into a sub-graph of a graph that all four Cores host, while Core 3 is stopped. Core 3 gets the share on a retry. It then refuses another value of the same version, as all Cores do, and still gets the next two shares directly, about as fast as the other three. |

Both read a share's arrival from the line that only the handler of a share sent
straight to the node writes, so the author's catalog, a sync, the reconciler or a
publish can't stand in for it. A scene that did not come about, such as a share
that took another way, fails with `NOT RUN`. The times are explained above the
tests.

## Run

```bash
pnpm run build
./scripts/devnet.sh clean && ./scripts/devnet.sh start 6
pnpm test:devnet:core-peers-features
```

Runtime ~11-14 min. The fill-the-gap test stops and restarts one of the
cores 2 to 4 via `./scripts/devnet.sh restart-node`, so expect that node to blip during
the run. The tests of the shares pause node 3's worker twice (SIGSTOP, SIGCONT). Before that they
connect both Edges to the restarted core again, as a node dials its cores only when it
starts.
