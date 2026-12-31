---
status: current
version: v10
audience: human+agent
doc_type: runbook
description: "Turn on read graphs so that DKG queries can match patterns across several assets at once, one step at a time, with a way back at each step."
---

# Read Graphs

A view query (`POST /api/query` with a `view`) matches each pattern inside one asset graph at a time. That is `semantics: "per-asset"`, the default. A node can also keep a **read graph** for a context graph and a memory layer: one graph that holds the union of that layer's asset graphs. View queries can then match patterns across assets (`semantics: "merged"`), and the node does not list the asset graphs to answer them.

Read graphs are off by default. This page switches the verifiable memory of one context graph to read graphs, one step at a time, and says how to back out at any step. Per-asset answers never depend on a read graph.

## Modes

`query.readGraphs` in `~/.dkg/config.json` sets a mode for each context graph and layer:

| Mode | What the node does |
| --- | --- |
| `off` | Keeps no read graph. This is the default. |
| `build` | Builds the read graph, updates it on every write to the layer, and checks it. No query reads it. |
| `serve` | The same as `build`, and view queries that ask for `merged` read it. |

- **Precedence:** the most specific setting wins:
  1. a context graph's mode for the layer;
  2. that context graph's default;
  3. the node's mode for the layer;
  4. the node's default.
- **Names:** layers use the view names of `/api/query` (`working-memory`, `shared-working-memory`, `verifiable-memory`). A context graph is named by its ID.
- **When it applies:** the daemon reads the section at start, so restart it after every change. An unknown key or value stops the start with `QUERY_CONFIG_INVALID` and names the key.

## Before you start

- **The store must support read graphs.** These stores do:
  - Blazegraph;
  - the managed `oxigraph-server`;
  - embedded Oxigraph;
  - a `sparql-http` endpoint whose `consistencyProfile` is `atomic-update` or stronger.

  On any other store the daemon refuses to start with read graphs on (`READ_GRAPHS_UNSUPPORTED`).
- **One node per store backend.** Read graphs assume that the node is its store's only writer, as the node's graph catalog does. Two nodes that share one store backend are not supported with read graphs in 10.1.1.
- **The rollback target must recognize read graphs.** The rollback target is the release `dkg rollback` would activate: the other slot on a Core, or the version in `previous-version` on an Edge. A release that does not recognize read graphs would treat them as ordinary graphs, so `dkg start` refuses read graphs while the target is such a release:

  ```text
  [QUERY-CONFIG] 1 validation error(s) - refusing to start.
    query.readGraphs: must be "off" while the rollback target (…) is older than …, the first release that recognizes read graphs
  ```

- **Plan for the space.** A read graph holds one copy of each distinct triple of its layer. The store grows by up to the size of that layer.

## Shared-memory snapshot catch-up

Large snapshot imports temporarily take the affected shared working memory read graphs out of service. On embedded Oxigraph, its worker, and Blazegraph, the first 16 member-graph writes of a sync round use normal maintenance. Later writes atomically mark the affected read graphs dirty and skip their incremental union updates. Verified memory and unrelated context graphs keep their normal behavior.

While the import is active, merged queries for those read graphs answer `view_not_ready`; per-asset queries remain available. The local builder waits until the import's writes have settled, then rebuilds and checks the union. A failed import still requests a builder pass. A process crash leaves the durable dirty state for startup recovery, so the unfinished union is not served as ready.

The optimization requires serialized atomic write plans. Managed native Oxigraph and other snapshot-isolated HTTP endpoints keep normal incremental maintenance. All writers sharing a backend must use the read-graph layer; direct backend writes do not participate in these safeguards.

## Switch a context graph's verifiable memory

The examples use the context graph `my-project`.

### 1. Set `build`

Add a rule for the context graph to the `query` section of `~/.dkg/config.json`:

```json
"query": {
  "readGraphs": {
    "contextGraphs": {
      "my-project": { "layers": { "verifiable-memory": "build" } }
    }
  }
}
```

Restart the daemon:

```bash
dkg stop
dkg start
```

- **Backfill:** the node fills the read graph on its background lane, so client queries and writes go first.
- **Writes:** from then on, every write to the layer's asset graphs also updates the read graph.

### 2. Wait for `ready`, then run the full check

Watch the state of the context graph's read graphs:

```bash
dkg store read-graphs status -c my-project
```

When they show `ready`, compare every `ready` read graph on the node with its asset graphs, in both directions:

```bash
dkg store read-graphs check
```

- **What the full check finds:** a triple an asset graph holds that the read graph lacks, and a triple the read graph holds that no asset graph holds.
- **The answer:** each read graph is `consistent`, `mismatch`, `skipped` (not `ready`) or `interrupted` (writes kept overlapping it). Run it again until every one is `consistent`.
- **A mismatch:** the read graph is marked dirty and rebuilt before it serves, and the command exits 1. It also exits 1 when the check itself fails.
- **The sampled check:** `--sampled` runs a quicker one on a few asset graphs and subjects of each read graph. On Blazegraph it reads at most 50,000 triples of a subject, so it can miss a leftover triple beyond them. Use the full check when you need to know that everything matches. The node also runs the sampled check in the background for as long as the read graph exists.

### 3. Run your workload, then check again

Let the node take its usual traffic, or drive every kind of write it takes:

- creating and sharing assets;
- promoting and publishing them;
- updates and removals;
- sync and catch-up;
- sub-graph registration;
- drafts.

Then run `dkg store read-graphs check` again.

### 4. Read the delta report with the context graph's owner

```bash
dkg view-semantics report -c my-project
```

The command needs the node-admin token.

- **How it is built:** while the read graph is `ready`, the node samples view queries on the context graph and compares the merged answer with the per-asset one.
- **What it shows:** how many sampled queries would get the same rows, how many lose only duplicate copies, and how many would get other rows. It lists the query shapes behind the changed rows.
- **Where changed rows come from:** patterns that join triples of different assets.

Go on only when the context graph's owner and its callers expect those answers.

### 5. Set `serve`

**Where another process writes the same store,** every writer must use this release's read-graph maintenance layer. Merged reads check the stored membership revision before graph discovery and after query execution. A change forces fresh graph discovery and one retry; another change returns `view_not_ready`. A failed catalog refresh is an error, never a stale successful answer. Direct backend writes that bypass maintenance remain unsupported.

When one process changes which sub-graphs or child context graphs are registered, it marks the read graphs this changes in the store, and the other processes stop serving them. Where it first has to read the registrations to know, the mark follows that read: usually within milliseconds, later when the store is too busy to answer it.

The stored revision is a sorted set of unique commit witnesses. Serialized backends replace it when a member becomes nonempty or empty, in the same transaction as the data. Persistent `oxigraph-server` permits overlapping snapshot transactions, so it replaces witnesses on every maintained member write: a concurrent deletion can invalidate an insert's assumption that its graph was already nonempty. This can require more catalog refreshes under continuous writes. A writer removes only witnesses visible to its transaction, so concurrent witnesses survive until a later writer observes and compacts them. The revision cannot lose an overlapping commit as a numeric counter could.

This changes the read-graph builder version. Existing rows without the new fields are rebuilt before they can serve merged queries. Stable queries perform two indexed state-row reads; full graph discovery is needed only when the observed revision/witnesses have changed or the bounded catalog evidence has been evicted.

Change the mode to `serve`, and restart:

```json
"my-project": { "layers": { "verifiable-memory": "serve" } }
```

The read graph normally stays `ready` across the restart. With the Oxigraph server that the node manages, the store can end before the node has stopped; the node then builds the read graph again at its next start. Callers can now ask for merged answers, per request:

```json
{
  "contextGraphId": "my-project",
  "view": "verifiable-memory",
  "semantics": "merged",
  "sparql": "SELECT ?product ?maker WHERE { ?product <https://schema.org/manufacturer> ?m . ?m <https://schema.org/name> ?maker }"
}
```

- **Requests without `semantics`** still get per-asset answers.
- **The response's `semantics` field** says which semantics answered.

### 6. Make `merged` the default (optional)

When the context graph's callers are ready, make `merged` the default for requests that do not ask:

```json
"query": {
  "readGraphs": {
    "contextGraphs": { "my-project": { "layers": { "verifiable-memory": "serve" } } }
  },
  "viewSemantics": { "contextGraphs": { "my-project": "merged" } }
}
```

- **Pinning:** a caller can still pin `"semantics": "per-asset"`.
- **Other layers:** a request that takes the default on a layer the node does not serve is answered per asset.

## Shared working memory

The same steps work for `shared-working-memory`, but keeping its read graph costs more on one path. On some stores, a snapshot import, such as a catch-up from peers, updates the read graph for every asset graph it replaces.

From 10.2.1, large imports on Blazegraph and embedded Oxigraph skip that work and rebuild the read graph once, as [Shared-memory snapshot catch-up](#shared-memory-snapshot-catch-up) describes. The managed `oxigraph-server`, which new installs use, and other snapshot-isolated HTTP endpoints still update it for every asset graph.

Measured on a local Blazegraph before that change, importing 1,000 asset graphs of 20 triples each (medians of three runs):

| Import | Read graphs off | Shared-memory read graph kept | Extra |
| --- | --- | --- | --- |
| Fresh | 39.6 s | 72.4 s | +83 %, about 33 ms per asset graph |
| Replacing existing graphs | 38.3 s | 75.2 s | +97 %, about 37 ms per asset graph |

Rebuilding the same read graph in one pass took 0.17 s. In every run the read graph equalled the union of its asset graphs.

- **What it means:** where an import updates the read graph for every asset graph, keeping it roughly doubles a snapshot import. A catch-up of 100,000 asset graphs takes about an hour longer.
- **When to leave it off:** keep `shared-working-memory` at `off` on nodes that catch up many asset graphs and either run a release before 10.2.1 or use `oxigraph-server` or another snapshot-isolated HTTP endpoint. A rule per layer does that, for example `"layers": { "verifiable-memory": "serve", "shared-working-memory": "off" }`.

## Back out

At any step, set the layer back to `off` and restart.

- **Queries:** answered per asset from the start.
- **The read graph:** the node no longer trusts it and marks it dirty at start.
- **To reclaim the space:**

  ```bash
  dkg store read-graphs drop -c my-project --yes
  ```

  Without `--yes` it only lists what it would drop. While a layer's mode is not `off`, the node builds its read graph again.
- **`dkg rollback`:** it drops the read graphs as part of the rollback.

## The commands

`dkg store read-graphs` asks the running daemon, with the node-admin token, so the daemon must be up.

| Command | What it does |
| --- | --- |
| `status` | Each read graph with its layer, state and generation, a count per state, what the builder is doing, and the last check |
| `check` | The full check of every `ready` read graph; `--sampled` for the quicker one |
| `rebuild` | Marks read graphs dirty; the node rebuilds them on its next pass. Watch with `status`. |
| `drop --yes` | Removes read graphs and frees their space |

- **Options:** `status`, `rebuild` and `drop` take `-c <context graph ID>` and `--layer wm|swm|vm` to narrow them. Every command takes `--json` to print the node's answer.
- **HTTP:** the same calls are `GET /api/store/read-graphs` and `POST /api/store/read-graphs/check`, `/rebuild` and `/drop`.

## What you'll see

| Signal | Meaning |
| --- | --- |
| A state in `dkg store read-graphs status`: `building`, `ready`, `dirty`, `repairing` or `rebuilding` | Only a `ready` read graph is checked and served. |
| `[read-graph] Marked dirty, to be rebuilt (…): <…>` in the daemon log | The read graphs it names will be rebuilt, for the reason in brackets. |
| `[read-graph] Paused until the registry of its context graph is read again (…): <…>` in the daemon log | The store did not answer a write to the context graph's metadata, or did not say after one which sub-graphs and child context graphs the context graph has, so the node cannot tell whether the read graph still has the right member graphs. The read graph shows as `dirty`, and the node keeps it up to date. It serves again as soon as the node can read that list, usually within seconds, with nothing rebuilt: `[read-graph] Back in service with nothing rebuilt (…)`. |
| `[read-graph-check] Read graph <…> does not equal the union of its member graphs (…)` in the daemon log | A check found a mismatch. The read graph is marked dirty and rebuilt before it serves again. |
| `dkg.store.read_graph_mismatches_total` | Mismatches, as a counter. Alert on any increase. |
| `dkg.store.read_graph_checks_total`, `dkg.store.read_graph_check_ms` | Checks by mode, outcome and layer, and how long they take. |
| `dkg.store.read_graphs` | Read graphs by state. |
| `503 VIEW_NOT_READY` with `Retry-After` | A merged request while the read graph is not `ready`, for example during a rebuild. Per-asset requests are not affected. |
| `400 SEMANTICS_UNSUPPORTED` | A merged request where merged answers do not apply, such as a layer the node does not serve. |

Metrics are exported once an OTLP endpoint is set; see [Monitor Store and Queue Pressure](backpressure-observability.md).

## If something goes wrong

| What you see | What to do |
| --- | --- |
| The daemon stops at start, with `READ_GRAPHS_UNSUPPORTED` in its log | The store cannot maintain read graphs. Set `off`, or move to a store listed above. |
| `dkg start` refuses: the rollback target is older than the first release that recognizes read graphs | Update so that the rollback target recognizes read graphs, or set `off`. |
| A read graph stays `dirty` or `rebuilding` | Merged requests get `503` until it is `ready`; per-asset answers keep working. Look for the `[read-graph]` and `[read-graph-check]` lines in the daemon log, which say why it left service. If they repeat, set `off` and open an issue with those log lines. |
| Every read graph is rebuilt after a start | Expected after `dkg publisher cancel`, `retry` or `clear` ran while the daemon was down. Nothing maintains read graphs in that process, so it marks them all dirty before it writes. Wait for `ready`; merged requests get `503` until then. |
| You suspect a read graph's answers | Run `dkg store read-graphs check`. To start one over, run `dkg store read-graphs rebuild -c <id>`. |
| Writes are slower | Compare the store's queue waits with the layer on and off ([Monitor Store and Queue Pressure](backpressure-observability.md)). Set `off` for the layer if they rise. |
