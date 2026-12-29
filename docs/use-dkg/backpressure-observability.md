---
status: current
version: v10
audience: operator+developer
doc_type: how-to
description: "Find out why a DKG node is slow: read its store, sync and job queue metrics, see where work is waiting, and decide what to change."
---

# Monitor Store and Queue Pressure

A node does its work through queues. Store reads and writes wait for a store slot. Sync with peers waits for a sync slot. Async share and publish jobs wait for a worker. When a node is slow, the useful question is where the work waits. This page shows how to find out.

It answers four questions:

1. Which scheduler and lane are under pressure?
2. Is work waiting, refused, or admitted but stuck?
3. What kind of work is it?
4. Did the node recover?

Everything on this page only observes. It changes no limits, no ordering and no retries. The settings that change how the async queues use the store are on [Async Queue Operations](async-queue-operations.md).

## Read current pressure

`GET /api/status` is public and shows only the overall state:

```json
{
  "backpressure": {
    "state": "degraded",
    "schedulers": [
      { "scheduler": "store", "state": "degraded" },
      { "scheduler": "sync-global", "state": "healthy" }
    ],
    "diagnosticsAvailable": "/api/diagnostics/backpressure"
  }
}
```

The detailed route needs the node-level admin token. Agent-scoped tokens are refused, because the answer describes node-wide work.

```bash
TOKEN=$(dkg auth show)
curl -sS \
  -H "Authorization: Bearer $TOKEN" \
  http://127.0.0.1:9200/api/diagnostics/backpressure | jq
```

It reports queued and in-flight counts, their limits, oldest ages, rejection counts and short summaries of the operations involved. It never shows request bodies, SPARQL text, graph or peer IDs, or queue payloads.

## Pressure states

| State | Meaning |
| --- | --- |
| `healthy` | No age, utilization, rejection or active-duration threshold is crossed. |
| `degraded` | A queue is old or at least 75% full, but not full. |
| `saturated` | A queue is full, or a rejection happened recently. |
| `stalled` | The oldest admitted operation has run past the scheduler's limit. |

The order is `stalled` > `saturated` > `degraded` > `healthy`. A rejection stays visible for 60 seconds, so a short burst is not missed between samples.

On `sync-global` the lanes share pools. Most work uses the `general` pool. Two reserves add slots for work that must not wait for a large transfer: `shared-memory`, with a queue of its own, and `control-plane`, whose work waits in the general queue. Each pool is judged against its own limits. When a pool's queue is full, every lane with work waiting in it reads `saturated`, because its next admission would be refused, whatever room the other pools have. A lane with nothing queued stays `healthy`. Those rows carry `stateReasons` (`depth`, `age`, `rejection`, `active_age`), which say which signals fired.

`pools` in the diagnostics shows each pool:

```json
"totals": { "queued": 20, "queueLimit": 36, "inflight": 10, "inflightLimit": 12 },
"pools": [
  { "pool": "general", "queued": 20, "queueLimit": 20, "inflight": 10, "inflightLimit": 10 },
  { "pool": "shared-memory", "queued": 0, "queueLimit": 16, "inflight": 0, "inflightLimit": 1 },
  { "pool": "control-plane", "queued": 0, "queueLimit": 0, "inflight": 0, "inflightLimit": 1 }
]
```

`totals` and the limits on a lane add all pools together. A lane with waiting work names the queue it was judged on in `poolPressure`. The log lines carry both fields. Busy slots alone never change a state. A pool without a queue (`queueLimit` 0) is full when `inflight` reaches `inflightLimit`; the state shows it only once work is refused.

A state is evidence, not a root cause. A stalled store operation can come from Blazegraph, Oxigraph, the disk or a caller that never finishes. Use the operation summaries and the nearby store log lines to go further.

## Log lines

The daemon samples every scheduler every five seconds. It logs:

- a warning when a lane enters or changes a non-healthy state;
- one summary warning per minute while that state lasts;
- an info line when the lane recovers.

Each message starts with `[backpressure]` and carries a JSON object:

```text
[warn] [backpressure] {"event":"transition","scheduler":"store","lane":"normal","state":"degraded","previousState":"healthy","queued":3,"queueLimit":4,"inflight":4,"inflightLimit":4,"oldestQueuedAgeMs":15234,"oldestActiveAgeMs":19310,"rejectedTotal":0,"queuedOperations":[{"operation":"blazegraph.query","count":3,"oldestAgeMs":15234}],"activeOperations":[{"operation":"publisher.swm.graphScopedReplace","count":4,"oldestAgeMs":19310}]}
```

## Async admission usage line

Every five minutes, and once at start, the daemon logs one `async_admission_usage` line. It shows whether the slow part of async share and publish is admission, the store or the workers. It is never rate-limited, and it is logged when the node is idle too, so it is the first place to look.

```text
async_admission_usage interval_s=300 store_rejections=store/background/publisher.asyncLift/queue_full:3 store_max_wait_ms=store/ack:80,store/background:812,store/health:0,store/normal:120 ... http=publish_async/enqueue/202/-:41,publish_async/snapshot_preflight/503/STORE_SCHEDULER_BUSY:2,share_async/enqueue/200/-:120 ...
```

Read it like this:

- **Counters** count since the daemon started. Subtract two lines to get a rate.
- **Latency and wait figures** cover the five minutes before the line. Each comes with its sample count (`_n`), and `-` means no samples.
- **Depths** are read when the line is written.

The [full field reference](https://github.com/OriginTrail/dkg/blob/main/packages/cli/docs/async-admission-usage-line.md) explains every field.

### Which fields answer which question

| Question | Fields | What to look for |
| --- | --- | --- |
| Is the store the slow part? | `store_wait_p95_ms`, `store_max_wait_ms`, `store_rejections` | Long waits or rejections on one lane. `store/ack` is the storage-ACK queue wait. |
| Are submissions refused? | `http` | `503` entries, with the phase and code that refused them. |
| Is admission slow? | `http_share_p95_ms`, `http_publish_p95_ms` | Time from request to answer on `share-async` and `publish-async`. |
| Is a backlog building? | `share_depth`, `lift_depth` | `queued` share jobs or `accepted` publish jobs that keep growing. |
| Are the workers keeping up? | `share_claim_*`, `lift_pickup_*`, `lift_pickup_free_*`, `lift_c2f_*` | Slow pick-up while a wallet is free (`lift_pickup_free_*`) points at the queue. Slow pick-up only while all wallets are busy means too few wallets. |
| Are jobs finishing? | `share_succeeded`, `lift_finalized`, `lift_failed` | Completions per minute, from the change between two lines. |
| Did share leases expire? | `share_reclaimed`, `share_abandoned`, `share_hb_*` | Any rise, or late lease renewals. |
| Is the store control path busy? | `store-control-share/control` and `store-control-publisher/control` in the store fields | Long waits or rejections there. They appear only while the path is on. |
| Are write checks shared? | `preflight_flights`, `preflight_joins`, `preflight_cache_hits`, `preflight_direct` | The join rate: `Δpreflight_joins` over all four `preflight_*` request counts. |
| Is job cleanup running? | `share_retention*`, `lift_retention*` | Present only while cleanup is on. `_pass_would_delete` counts what a pass would remove. |

The daemon also logs a `resource_usage` line every five minutes, with memory and the store and sync slots in use. It includes the control path's slots while the path is on.

For one investigation, two traces add detail. Start the daemon with `DKG_ASYNC_PROMOTE_ADMISSION_TRACE=1` for share admission, or `DKG_ASYNC_PUBLISH_TRACE=1` for publisher claims. Both are off by default. The share admission trace also samples event-loop use, observes garbage collection and outgoing store HTTP timing, and logs several lines per share plus any share-queue lock held for a second or more, so keep it to the investigation window.

## Sync progress line

Every five minutes in which sync has something to report, the daemon logs one `sync_progress` line. Two lines in a row usually tell you whether the node is catching up or is stuck:

```text
sync_progress interval_s=300 graphs_recovering=12 graphs_reached=31 assets_stored=5210 stored_graphs=36 durable_deferrals=1240 deferred_graphs=37 peer_skips=310 skipped_peers=12 probe_failures=14 probe_failed_peers=12 store_busy_scans=collectionUpdates:2
sync_progress interval_s=300 graphs_recovering=9 graphs_reached=14 assets_stored=4875 stored_graphs=17 durable_deferrals=1105 deferred_graphs=30 peer_skips=290 skipped_peers=12 probe_failures=12 probe_failed_peers=12 store_busy_scans=-
```

This node is catching up: it stored thousands of Knowledge Assets in both intervals, and graphs are finished. The deferrals only mean that graphs take turns on the sync slots.

**A node is stuck when `graphs_recovering` is above zero and both `assets_stored` and `graphs_reached` are `0` in two lines in a row.** Durable sync then stored nothing that the node lacked for ten minutes. Before you act, rule out these cases:

- **One long transfer.** It can run for up to 11 minutes and stores nothing until its data has arrived. With few sync slots, all other graphs wait for it. Look at the third line.
- **No free sync slot.** With `durable_deferrals` above zero, the graphs may only be waiting. Look at `sync-global` pressure for the work that holds the slots.
- **Peers that refuse or fail.** A graph that every peer refuses to serve to this node stays in `graphs_recovering` for as long as the node is subscribed to it. So does a complete graph whose last check failed at every peer it asked, until a check succeeds, and a graph with stored assets when only peers without that graph are left. The rest of the node can be fine.
- **A store too slow to check a large graph.** The node then downloads the graph once. If that finds it complete and later checks don't end either, the graph is left as it is, and downloaded again only after 15 to 60 minutes. When the node stored assets for it meanwhile, it stays in `graphs_recovering` until a check or a download confirms it. The log then says `a full download just found the graph stored, so the next recovery checks again`.
- **Data in the older format,** which is not kept as one graph per Knowledge Asset. It is not counted in `assets_stored`, so a graph with such data can load without showing progress.
- **Assets that the node already holds as shared content.** When such an asset was published, the node moves its own copy from Shared Working Memory to Verifiable Memory. That is not counted in `assets_stored`, so a graph that catches up only this way shows no progress.
- **Data that arrives through the changelog,** on a node whose configuration sets `store.changelog`. Its waits for a slot are in `durable_deferrals`, but what it stores is not in `assets_stored`.

The warning `Sync for context graph "…" from … failed: …` names the graph, the peer and the reason.

One graph can also be stuck while the node stores assets for others. If `graphs_recovering` does not fall over many lines, look for that warning, even when `assets_stored` is above zero.

| Field | Meaning |
| --- | --- |
| `graphs_recovering` | Graphs that the node could not confirm as complete, read when the line is written: the last attempt asked at least one peer and ended early, an attempt has stored assets and the graph is not done, also while the transfer still runs, or a peer had nothing for a graph of which sync has stored assets since it was last complete. An attempt that ended because no sync slot was free counts only when the last peer it asked had failed or refused. When that peer had served the graph, an earlier failure counts no longer either. An attempt that ended because the store was too slow to check a graph that a full download had found complete counts only when sync has stored assets for the graph since. A graph is complete when the node holds everything that the answering peer lists for it. |
| `graphs_reached` | Graphs confirmed as complete after durable sync had stored something for them. |
| `assets_stored`, `stored_graphs` | Knowledge Assets that durable sync stored and whose content the node did not hold in that version, and their graphs. Reading or writing again what the node already holds does not count, nor does writing an asset again whose stored copy could not be read or has too many rows to compare. |
| `durable_deferrals`, `deferred_graphs` | Times a sync of Verifiable Memory was put off because no sync slot was free, and the graphs. A graph that was put off asks again at least every 75 seconds, and each time counts. One that let other graphs go first counts once when it no longer waits for its next turn. Checks of complete graphs wait here too. |
| `peer_skips`, `skipped_peers` | Times recovery went without a peer that had just failed its network identity probe, and the peers. One attempt can count the same peer several times, once for each of its transfers. |
| `probe_failures`, `probe_failed_peers` | Identity probes that failed, for recovery or for other work, and the peers. This includes peers whose identity proof was rejected, for example because they belong to another network. The warnings `Network identity probe for` and `Rejected peer` name the peers and the reason. |
| `store_busy_scans` | Chain event scans put off because the store was too busy for background work, by poll lane, or `-`. Look at `store` pressure. |

All fields except `graphs_recovering` cover the last `interval_s` seconds. In the first interval that includes the start of the daemon, so it is longer than the others. `graphs_recovering` counts every such graph. The other numbers of graphs and peers stop at 1,024; `1024+` means that many or more. The line names no graph and no peer. When no graph is recovering and nothing was counted, no line is logged, except one after the last line with graphs recovering. A line that could not be written is written at the next interval, unchanged, and what happened meanwhile is in the line after it.

`graphs_recovering=0` does not prove that every graph is complete. These are not in the line:

- graphs that still wait for their first transfer, or have it running and have stored nothing yet;
- graphs for which no peer could be asked, also because of a fault on the node itself. The warning `Durable recovery slice … failed: …` gives the reason;
- graphs of which the node has stored nothing, when the last peer it asked had nothing. The peer that has the graph may have failed just before, so also look for the `Sync for context graph` warning when there is no line;
- Shared Working Memory, graphs synced through a catalog, and snapshot downloads.

## Tuning foreground catch-up

On `sync-global`, the operation label reads `<work class>:<source>`. The source is what started the work:

| Source | Started by |
| --- | --- |
| `catchup-foreground` | an explicit catch-up (`POST /api/context-graph/subscribe`) |
| `catchup-background` | automatic catch-up after approval or reconcile |
| `on-connect` | sync after a peer connects |
| `reconcile` | the periodic sync reconciler |
| `vm-recovery` | repair of specific missing Knowledge Assets |
| `swm-recovery` | targeted Shared Working Memory recovery |
| `unspecified` | a caller that named no source |

So `durable:catchup-foreground` with `count: 4` means four explicit catch-ups are waiting. No graph or peer ID ever reaches a label.

Three variables tune foreground catch-up, which shows up as `catchup-foreground` pressure. The daemon reads them once at start, so restart after a change. No startup line names them.

| Variable | Default | Effect |
| --- | --- | --- |
| `DKG_CATCHUP_STOP_ON_PROOF` | on | Asks peers in growing waves and stops once the curator has settled every requested plane. Set `0`, `false`, `no` or `off` to ask every sync-capable peer instead, if a graph lands short. |
| `DKG_CATCHUP_BACKPRESSURE_MAX_WAIT_MS` | `180000` | How long one plane may be refused by `sync-global` before the job reports a retryable `deferred`. `0` turns retries off; a blank value counts as unset. |
| `DKG_CATCHUP_MAX_CONCURRENT_PEERS` | `4` | The most per-peer sync rounds at once. Above the `sync-global` queue depth, one catch-up can fill the scheduler by itself. |

## Metrics and OpenTelemetry

Metrics export is off until you set an OTLP metrics endpoint, either `telemetry.metrics.endpoint` in `config.json` or `OTEL_EXPORTER_OTLP_METRICS_ENDPOINT`. Restart after setting it.

The scheduler gauges carry `scheduler` and `lane` attributes:

| Metric | Shows |
| --- | --- |
| `dkg.backpressure.queue_depth`, `dkg.backpressure.inflight` | This lane's own waiting and running work |
| `dkg.backpressure.pressure_depth`, `dkg.backpressure.pressure_inflight` | The counts that belong with `queue_limit` and `inflight_limit`. On `sync-global` they add all pools together, and the state is judged on each pool alone (see below) |
| `dkg.backpressure.queue_limit`, `dkg.backpressure.inflight_limit` | The configured ceilings |
| `dkg.backpressure.pool_queue_depth`, `dkg.backpressure.pool_queue_limit`, `dkg.backpressure.pool_inflight`, `dkg.backpressure.pool_inflight_limit` | Each `sync-global` pool against its own limits, with a `pool` attribute instead of `lane` |
| `dkg.backpressure.oldest_queued_age_ms`, `dkg.backpressure.oldest_active_age_ms` | Head-of-line age and oldest running work |
| `dkg.backpressure.events_total` | Lifecycle and rejection events |
| `dkg.backpressure.queue_wait_ms`, `dkg.backpressure.active_duration_ms` | Histograms of finished waits and run times |

Compute utilization as `pressure_depth / queue_limit`, not `queue_depth / queue_limit`. On `sync-global` compute it as `pool_queue_depth / pool_queue_limit`: the lane figures there count all pools together, so they can look low while one pool is full. Never sum them across lanes. Where the `syncAdmission` setting splits admission into partitions, a lane can fill its own part of the general queue first. `poolPressure` in the diagnostics and the log shows that.

The store scheduler adds `dkg.store.scheduler_queue_wait_ms`, `dkg.store.scheduler_operation_duration_ms` and `dkg.store.scheduler_rejections_total`, labelled by `priority`. The control path's schedulers report `priority="control"`. The async queues add `dkg.async_admission.*`, `dkg.async_queue.*`, `dkg.async_share.*` and `dkg.async_lift.*` instruments; the field reference lists them.

## How it works

The node registers these schedulers:

- `store`: the external-store scheduler, with the lanes `ack`, `health`, `normal` and `background`;
- `sync-global`: the process-wide sync admission queue;
- `store-control-share` and `store-control-publisher`: the store control path's schedulers, one `control` lane each. They exist only while the path is on.

Each scheduler keeps its own policy. A shared tracker records counts, ages and short operation labels, never payloads. The registry feeds `/api/status`, the diagnostics route, the monitor's log lines and OpenTelemetry. The sync responder limiter is not instrumented. The architecture diagram and the capacity-model details are in the [`dkg-core` README](https://github.com/OriginTrail/dkg/blob/main/packages/core/README.md).

## Failure containment

Observation never blocks the work it observes:

- a metric that fails to record does not change admission or completion;
- one broken source shows in the registry's `failures` list and does not hide healthy sources;
- a failing log callback does not stop the monitor;
- the monitor's timer stops when the daemon shuts down.
