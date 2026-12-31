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
| **Shares** | An Edge shares into a sub-graph of a graph that all four Cores host, while Core 3 is stopped. Core 3 gets the share on a retry. Then it gets the next three directly, about as fast as the other three Cores: another value of the same asset and two new assets. On every Core the later value has taken the place of the first one. |

The last one reads a share's arrival from the line that only the handler of a share
sent straight to the node writes, so the author's catalog, a sync, the reconciler or a
publish can't stand in for it. When the scene did not come about, for example because
the share took another way, it is set up again with a new graph, and after the third time
the test fails with `NOT RUN`. Every five minutes from its start a
Core may ask its peers for the catalog of its graphs, which changes the way of a share.
The test reads from the logs when that is due and waits up to about three minutes for a
time between. The times are explained above the test. A share that no core confirmed is
kept and offered again; that is tested in
`packages/agent/test/swm-share-holder-cores.test.ts`.

## Run

```bash
pnpm run build
./scripts/devnet.sh clean && ./scripts/devnet.sh start 6
pnpm test:devnet:core-peers-features
```

Runtime ~4-8 min. The fill-the-gap test stops and restarts one of the
cores 2 to 4 via `./scripts/devnet.sh restart-node`, so expect that node to blip during
the run. The test of the shares pauses node 3's worker once (SIGSTOP, SIGCONT). Before
that it connects both Edges to the restarted core again, as a node dials its cores only
when it starts.
