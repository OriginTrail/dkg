---
status: current
version: v10
audience: human+agent
doc_type: how-to
description: "Choose where a DKG node keeps its graph data: the default Oxigraph server, Blazegraph, an embedded store or your own SPARQL endpoint."
---

# Storage Backends

A DKG node keeps its knowledge in a triple store. The store you choose decides how large your graphs can grow, how the data is kept on disk, and whether you can reuse a store you already run. Most nodes keep the default.

## Store defaults

New installs use a **daemon-managed local Oxigraph server** (`store.backend: "oxigraph-server"`). `dkg init`, `dkg openclaw/hermes/mcp setup` and the wizard default all write this block. The daemon fetches the pinned `oxigraph` binary on first boot and runs it on loopback. It gives concurrent reads (MVCC) and incremental RocksDB persistence.

A config with **no** `store` block falls back to the embedded, in-process **`oxigraph-worker`**. It is a single-writer store that rewrites its N-Quads dump under `dataDir` on every flush. It suits development and small nodes. Up to 750,000 rows, the store answers nothing while a save reads all rows: about a second, but longer in the first save after a start. With 750,000 rows that first save took 9 seconds on a fairly busy computer, 13 to 25 seconds under heavy load, and up to 87 seconds with a heap of 1 GB (31 to 205 seconds in 10.2.7 and earlier). With more rows, questions wait only while one graph is read, and writes wait until the save has read the whole store: about four seconds with a million rows on a busy computer.

A node on the embedded store says so in its log at the start and in `dkg status`. That is no reason to change `store.backend`:

- The new store starts empty. The node does not move your data, and it refuses to start on the new store until you set `DKG_ACCEPT_STORE_RESET=1`.
- The node remembers how far it has read the chain, and a change of the store does not reset that. So it does not fetch older published assets again by itself.
- Drafts, and anything else only your node holds, stay behind in `store.nq`. Large texts lie beside it in `literal-blobs`. Keep both, best as a copy outside `dataDir`: when a release changes the network's chain marker, the node renames `store.nq` to `store.nq.pre-wipe-…` and keeps only the newest three of these files.

The async share and publish queues can also get store slots of their own, called the store control path. It is on for Blazegraph and managed Oxigraph stores on hosts with more than 2 CPUs. It is off for other backends, including `sparql-http`, and on hosts with 2 CPUs or fewer. The embedded store never uses it. To change it, see [Async Queue Operations](async-queue-operations.md#store-control-path).

### Embedded snapshot timing

The daemon's `oxigraph-worker` uses an adaptive delay. It ignores
`store.options.flushDelayMs`. Only callers that construct the embedded
store directly can set `flushDelayMs`.

When both saves succeed, a write just after snapshot capture waits for
that save to finish, the delay and the next save before it is durable.
If each save takes three seconds and the delay is five seconds, a crash
can lose about
eleven seconds of writes. Longer saves can extend this window. The
managed Oxigraph server persists data incrementally through RocksDB.

A failed background save leaves pending writes in memory. There is no
automatic retry timer after failure. On an idle store the loss window
can keep growing even after disk space is restored. Check the flush
error, correct its cause and confirm a successful save. The next write
schedules a retry or an explicit flush can retry immediately.

## External SPARQL store: `sparql-http`

The node can use any **SPARQL 1.1 Protocol**–compliant store you run yourself, instead of the managed Oxigraph server. That gives you:

- **Real on-disk persistence** (e.g. Oxigraph server with RocksDB)
- **Larger graphs** without holding everything in the Node process
- **Existing infrastructure** (GraphDB, Blazegraph, Jena Fuseki, Neptune, Stardog)

Configure the node to use the **`sparql-http`** backend with a **query endpoint**. `updateEndpoint` is optional and defaults to `queryEndpoint`, which covers stores that use one URL for both query and update.

### Config (CLI / config.json)

In `~/.dkg/config.json` (or your `DKG_HOME` config):

```json
{
  "name": "my-node",
  "apiPort": 9200,
  "listenPort": 9001,
  "store": {
    "backend": "sparql-http",
    "options": {
      "queryEndpoint": "http://127.0.0.1:7878/query",
      "updateEndpoint": "http://127.0.0.1:7878/update"
    }
  }
}
```

Optional:

- **`updateEndpoint`** — SPARQL update endpoint. Defaults to `queryEndpoint` when omitted.
- **`timeout`** — request timeout in ms (default `30000`).
- **`auth`** — `Authorization` header value, e.g. `"Bearer <token>"` or `"Basic <base64>"`.
- **`consistencyProfile`** — the transactional guarantee your endpoint provides. Defaults to `"best-effort"`. See below.

### Transactional guarantees (`consistencyProfile`)

The node cannot infer what runs behind a SPARQL URL, so an explicitly configured `sparql-http` endpoint is assumed to give no transactional guarantees. Declare what your server actually provides:

| Value | Meaning | Unlocks |
| --- | --- | --- |
| `"best-effort"` (default) | No guarantee is claimed. | — |
| `"atomic-update"` | A whole multi-operation SPARQL Update applies as one transaction. | Atomic data/metadata replacement, required by RFC-64 graph-scoped materialization and durable sync. |
| `"atomic-readback"` | Adds that a query issued after a completed update observes that update. | Everything above, plus receipt-bearing author-commit CAS. |

```json
{
  "store": {
    "backend": "sparql-http",
    "options": {
      "queryEndpoint": "http://127.0.0.1:7878/query",
      "updateEndpoint": "http://127.0.0.1:7878/update",
      "consistencyProfile": "atomic-readback"
    }
  }
}
```

A single-process Oxigraph server (the `oxigraph serve` command below, or the same binary in Docker) provides `atomic-readback`; the daemon-managed `oxigraph-server` backend declares it for you. Declare it only when your deployment really provides it — the setting states a guarantee, it does not relax a check. A federating proxy, a read replica or a multi-writer cluster in front of the endpoint may not qualify.

{% hint style="warning" %}
Leaving this at the default on a node that syncs RFC-64 Context Graphs means every graph-scoped materialization is refused with `VM_ATOMIC_REPLACE_UNSUPPORTED`, and the node converges nothing while its peers look healthy.
{% endhint %}

### Oxigraph server

1. **Install and run Oxigraph** (Rust binary with RocksDB):

   - Download from [oxigraph/oxigraph releases](https://github.com/oxigraph/oxigraph/releases) or build from source.
   - Run the server, e.g.:
     ```bash
     oxigraph serve --bind 127.0.0.1:7878 --location /path/to/oxigraph-data
     ```
   - Default paths are often `/query` and `/update` (check the server’s docs).

2. **Point the DKG at it** using the `sparql-http` config above with your host/port.

3. Start the DKG node as usual; it will use the remote store for all triples.

{% hint style="info" %}
For a local Oxigraph server you do **not** have to run it yourself: set `"store": { "backend": "oxigraph-server" }` (the `dkg init` default) and the daemon fetches the pinned `oxigraph` binary, spawns it on `127.0.0.1`, and supervises it. Use the manual `sparql-http` steps above only when you run Oxigraph (or another SPARQL store) yourself or off-host.
{% endhint %}

Managed Oxigraph accepts optional launch settings under `store.options`:

```json
{
  "store": {
    "backend": "oxigraph-server",
    "options": {
      "port": 7878,
      "location": "/var/lib/dkg/oxigraph-data",
      "cacheDir": "/var/lib/dkg/oxigraph-bin",
      "clientTimeoutMs": 30000,
      "memoryHighMiB": 2048,
      "memoryMaxMiB": 3072
    }
  }
}
```

The daemon sizes the startup readiness wait automatically from the RocksDB write-ahead log retained in `location`. Oxigraph is not closed cleanly on shutdown (it installs no SIGTERM handler), so every start replays the previous session's log, and that replay is what a fixed deadline used to cut short. The derived wait assumes a pessimistic 4 MB/s replay floor and is not truncated below that work allowance; when a replay is pending the daemon logs the size and the allowance, then reports progress every 10 seconds.

`readyTimeoutMs` **overrides** that automatic sizing with an explicit maximum, used verbatim and never extended. It must be a positive integer; invalid values are ignored. You normally should not set it — if you configured it as a workaround for a node that would not start, remove it. When an explicit value is lower than the automatic estimate the daemon logs a warning naming both numbers, because that combination is what keeps a recovering node down.

Managed Oxigraph retains its RocksDB write-ahead log (WAL) for as long as the store process runs; any reopen of the store, such as a node restart, replays and truncates it. By default nothing else trims it. The daemon measures the retained WAL once per minute and reports it in the node log when it first reaches 4 GiB and again each time it has doubled since the last report (`... of write-ahead log is retained and it grows until the store is reopened; the maintenance reopen is off`). Plan a node restart, or turn on the maintenance reopen described next, before the log fills the disk or makes the next start slow: the startup wait above is sized from this log.

**Maintenance reopen (opt-in).** Set `store.options.walRestartThresholdBytes` to a positive safe integer, a size in bytes, and the daemon reopens the store when the retained WAL reaches that size:

```json
{ "store": { "backend": "oxigraph-server", "options": { "walRestartThresholdBytes": 4294967296 } } }
```

It is off unless you set it, because a reopen is not free. When the threshold is reached the daemon immediately stops admitting store work: from that moment every new operation is refused with `Managed Oxigraph is recovering; <operation> was not started` and `outcome: "not_started"`, so publishes fail fast instead of being cut through mid-write. The daemon then waits for the already-admitted operations to drain and for 30 seconds with nothing admitted or queued, and only then performs an ownership-verified supervised reopen. Both the drain and the idle guard are evaluated on that once-per-minute sample, so expect one to two minutes of refused store work before the reopen is even requested, plus the reopen itself — a WAL that large replays slowly. A successful read-write open replays and truncates the retained WAL, which bounds growth across long daemon sessions without cutting through an active query or update. After a completed reopen the threshold check itself is suspended for one hour, so that a node whose WAL is still above the threshold once replay finishes does not reopen again every idle window; a WAL that crosses the threshold inside that hour pauses admission only once the cooldown has elapsed.

Choose the size from how fast the node writes. A reopen comes about every *threshold ÷ WAL growth per hour* hours and never more often than once an hour, so a small threshold bounds the WAL to roughly one reopen per hour rather than to the configured size at all times. The size the daemon logs at each start, and the reports above, tell you the growth; a node that takes many writes can retain several GiB an hour. When the option is set the daemon says so at start (`WAL maintenance reopen is on: ...`). A value that is not a positive integer number of bytes (zero, negative, fractional, a string) is ignored with a line in the log, and the reopen stays off.

`clientTimeoutMs` is the SPARQL HTTP client deadline in milliseconds. Managed Oxigraph defaults to 30 seconds. Without an explicit native deadline, Oxigraph 0.5.x client deadlines are capped at 55 seconds, ahead of the server's implicit 60-second HTTP cutoff. A client deadline triggers a supervised database restart, since ending an HTTP request does not prove that the database stopped working on it. This applies to updates as well as queries: a timed-out `INSERT DATA` restarts the whole managed database and interrupts every concurrent write, so retry those with the existing indeterminate-outcome/idempotency handling.

If a caller cancels an in-flight managed read earlier, the caller still receives its cancellation immediately. The adapter retains the original deadline for possible abandoned database work and requests recovery then, unless that database generation has already restarted or the store has closed. This is conservative: an abandoned query may have finished without the client receiving confirmation. Recovery restarts the whole managed database and can interrupt concurrent writes; use the existing indeterminate-outcome/idempotency handling when retrying them. Repeated recovery indicates that the query workload still needs investigation.

`queryTimeoutS` opts into the native Oxigraph query deadline (`oxigraph serve --timeout-s`); it is not derived or enabled by default. Oxigraph 0.5.x creates timer threads per query, so enabling long native deadlines under load can exhaust resources. On macOS with 0.5.x the daemon omits this unsafe native option even when configured. On supported combinations an explicit value extends `clientTimeoutMs`, if needed, so the native deadline has at least five seconds to fire first. The client deadline also bounds updates and response decoding, and an update that hits it requests a supervised restart exactly as a query does. Restart the node after changing launch settings.

Blazegraph uses the same bounded/retryable DKG contract with backend-specific cancellation semantics. Its 30-second client deadline sends a 35-second `X-BIGDATA-MAX-QUERY-MILLIS` server bound (the client deadline plus five seconds, for any configured timeout): the server limit caps abandoned work, and because it always expires after the client deadline, Blazegraph's mid-stream timeout behavior cannot be mistaken for a complete CONSTRUCT result. Store admission pressure returns `503 STORE_SCHEDULER_BUSY` with `outcome: "not_started"`; an adapter deadline returns `503 STORE_OPERATION_TIMEOUT`, `retryable: true`, and `outcome: "indeterminate"`. For an indeterminate write, retry the same Knowledge Asset name/idempotency key rather than creating a new asset.

On Linux hosts using systemd, `memoryMaxMiB` runs managed Oxigraph in a dedicated transient user scope with a finite hard limit and disables swap for that scope, so database pressure cannot spill into host swap and stall the node. Optional `memoryHighMiB` sets its soft reclaim threshold and must not exceed `memoryMaxMiB`. This keeps Oxigraph outside the DKG daemon service's cgroup, so a finite `MemoryMax` on the daemon cannot kill the store or throttle the Node.js control plane as one combined process group. Enable lingering once for the node service account (`sudo loginctl enable-linger <dkg-user>`) so its user manager and bus exist before the system service starts at boot; verify with `systemctl --user is-system-running` as that account. The daemon supplies the required user-bus environment automatically. Startup fails rather than silently dropping configured limits when the scope cannot be created.

The scoped watchdog requires util-linux `setpriv` with `--pdeathsig` support on Linux. It installs a kernel parent-death signal so abrupt watchdog death also terminates Oxigraph and releases its database lock. After daemon loss or a forwarded shutdown signal, a child that ignores graceful termination is killed after five seconds. Missing `setpriv` fails startup instead of launching an unprotected database.

Without memory limits, managed Oxigraph on Linux and macOS runs under the same parent watchdog, in the daemon's own cgroup and without the `setpriv` requirement. When the supervisor kills an unresponsive daemon worker, which cannot stop its children itself, the watchdog stops Oxigraph within about a second and the respawned worker can open the store. The watchdog notices because it is reparented, so a recycled daemon PID cannot hide the daemon's death. On Windows, Oxigraph is still launched directly.

The daemon records who owns the store in `dkg-oxigraph-owner.json` in the store directory. It writes the record right after starting Oxigraph (the daemon, the process it launched, and the binary), then adds Oxigraph itself once the store is ready. Each process is identified by PID and process start time, within the boot the record was written in: after a reboot the record is ignored and only the command and parent rules below apply. Before each Oxigraph start, the daemon stops a process that holds `<location>/LOCK` only in these cases:

- The recorded daemon or launcher has exited, and the process is either the Oxigraph named in the record (its PID and start time, still running this node's Oxigraph for this store: a start time alone can repeat within its one-second resolution on macOS), whichever process adopted it afterwards (PID 1, a subreaper such as a `systemctl --user` manager, or a watchdog that cannot act), or, for a launch killed before its store was ready, a child of the recorded launcher that runs this node's Oxigraph for this store.
- It runs this node's Oxigraph as `serve --location <location>`, with that binary as the program itself rather than an argument to another program (the recorded binary, the current binary or the `oxigraph` on PATH, or a pinned `oxigraph-vX.Y.Z` download in the managed binary cache), no live recorded owner exists, and its parent is gone: it was reparented to PID 1 or its parent has exited. This covers orphans from releases before the owner record.

Command lines are compared argument by argument where the platform exposes them (`/proc` on Linux). macOS shows only the joined command text, so there a store or binary path that contains whitespace is never matched. While the recorded daemon and launcher both run, no holder is touched. Only a confirmed exit counts: if the record exists but cannot be read, or the daemon cannot read a recorded owner, the holder or its parent (a `ps` timeout, a `/proc` read error), it leaves the holder running and logs why. A record with unrecognised content is ignored, as if there were none. Any other process holding the lock is logged with its parent's command and left running. An orphan from an earlier release that a subreaper adopted cannot be told apart from a process with a live owner, so stop it by hand. The daemon never removes or rewrites the LOCK file, and never adopts an older Oxigraph process.

Size the daemon service and Oxigraph scope independently, while keeping their combined maxima within host capacity. For example, an 8 GiB node can reserve 3 GiB for managed Oxigraph and place a separate finite 4 GiB cap on the DKG service, leaving roughly 1 GiB for the OS. These options are deliberately opt-in and are not supported on non-systemd platforms.

### Other stores

- **Blazegraph:** One URL for both query and update. Set only `queryEndpoint` or set both options to the same URL (e.g. `http://127.0.0.1:9999/blazegraph/namespace/kb/sparql`).
- **Apache Jena Fuseki:** Typically `http://host:3030/dataset/query` and `http://host:3030/dataset/update`.
- **GraphDB, Neptune, Stardog:** Use the vendor’s SPARQL query and update URLs; add `auth` if required.

### Store concurrency budget

The node's shared store queue runs at most `DKG_STORE_MAX_CONCURRENT` operations at once (4 by default), capped at the host's CPU count (but at least 2). One slot stays reserved for storage acknowledgements and one for health checks. Where the [store control path](async-queue-operations.md#store-control-path) is on, the job queues get up to three more slots on top of that (one for sharing, two for publishing), so a 4-slot node can send the store up to 7 operations at once. To make the shared limit cover every store call, switch the control path off as well.

A remote store that is slow because of request latency, not CPU, can sometimes do more at once. `DKG_STORE_CONCURRENCY_POLICY=configured` removes the CPU cap, so `DKG_STORE_MAX_CONCURRENT` becomes the exact size of the shared queue; the two reserved slots stay reserved. Raise it only after comparing queue waits, completed work and the store's own load before and after, on your store and workload. To roll back, remove the variables and restart.

### Blazegraph provisioned by `dkg init` (Docker)

When you pick the `blazegraph` backend in `dkg init` and leave the URL blank, the CLI offers to provision a container itself. For new containers, the provisioner uses the pinned multi-architecture image and data path declared in `blazegraph-image.json`, stores the journal in a named Docker volume, and uses `--restart unless-stopped`. Blazegraph output uses Docker's compressed `local` log driver with a 4 GB rotation budget (`200m` × 20 files), so an unattended container cannot fill the host disk. The provisioner auto-bumps the host port if 9999 is taken and is idempotent — re-running `dkg init` against an already-provisioned namespace reuses the running container.

A new container's Java VM gets a bounded heap and `-XX:+ExitOnOutOfMemoryError`. If Blazegraph runs out of heap, the VM exits, the container stops, and its restart policy starts it again on the same journal, instead of leaving Blazegraph running without answering. The heap is 40% of the memory Docker reports (`docker info`: the host's memory on Linux, the virtual machine's under Docker Desktop), kept within 2–8 GiB. To choose it yourself, set `DKG_BLAZEGRAPH_HEAP_MB` to a whole number of MiB, such as `4096`, before `dkg init` creates the container; any other value stops provisioning with an error. The heap is set when the container is created: a container created before 10.2.2 keeps the Java VM's default heap until it is recreated, as described in [Move an existing container onto the bounded heap](#move-an-existing-container-onto-the-bounded-heap).

A reused legacy container is never recreated automatically, because doing so could discard its journal. If its volume or log policy does not match the current configuration, the CLI prints explicit backup/migration and unbounded-log warnings instead.

With the `blazegraph` backend, `dkg status` and `GET /api/status?probeStore=true`
read one entry from the named store identity graph. This catches a stalled index
even when a basic `ASK` still works. An empty answer counts as reachable. If the
read is still pending after five seconds, status reports `no-answer`. Concurrent
checks share the pending read. The probe writes nothing and never restarts the
container.

#### Move an existing container onto the bounded heap

Docker cannot change the Java options of a container that exists, so a container created before 10.2.2 runs on the Java VM's default heap until it is recreated. `dkg store blazegraph-heap` recreates it for you. On its own it changes nothing: it inspects the container and shows what it would do.

```bash
dkg store blazegraph-heap            # show the container's Java options, its statement count and the plan
dkg stop                             # or stop the service that runs the node
dkg store blazegraph-heap --apply    # move it
dkg start
```

With `--apply`, and the node stopped, the command:

1. counts the namespace's statements (starting the container first if it is stopped);
2. renames the container to `<name>-before-heap-move` and turns off its restart policy;
3. creates a new container with the same name, image, port, journal volume, restart policy and log options, plus `TOMCAT_JAVA_OPTS=-Xmx<heap>m -XX:+ExitOnOutOfMemoryError`, connects it to every other network the old one is on, with the same aliases, addresses, links and driver options there (`docker network connect`), and checks that it has every other setting of the old one as `docker container inspect` shows them (all of `Config` and `HostConfig`, and each network with its endpoint settings), apart from the few that Docker fills in itself, such as its default network's name;
4. stops the old container (`docker stop -t 120`) and starts the new one;
5. checks that the new Java VM runs with that heap and the exit flag, and that the statement count is unchanged;
6. removes the old container with `docker rm`, which keeps the journal volume. The old container's Docker logs go with it, so save them first (`docker logs <name>`) if you want them.

If any check fails, it removes the new container and starts the old one again, as it was; when the new container lacks a setting, the old one has not stopped at all. It only ever removes a container it created itself, never one that another run or someone else created. One `--apply` at a time moves a container: renaming it in step 2 is the move's lock. Docker renames a container one request at a time, so when several runs start together, one renames it and the others change nothing. The old container gets its name back only when it runs again, as the last step of putting it back. The heap follows the rule for new containers, or `DKG_BLAZEGRAPH_HEAP_MB` when it is set; run the command again with `DKG_BLAZEGRAPH_HEAP_MB` to change the heap of a container that already has one. The command exits 0 when the container runs with a bounded heap, and 1 otherwise, including after a dry run that found a move to make.

It reads the node's config from the node home (`DKG_HOME`, or the default). If the node runs as a service with `DKG_HOME` set, set the same `DKG_HOME` when you run the command. The command changes nothing, and says why, when:

- the node's store is not the Blazegraph container that `dkg init` created (`store.options.managedByDkg` is not `true`). For a Blazegraph you run yourself, add `-Xmx` and `-XX:+ExitOnOutOfMemoryError` to its Java options;
- the container keeps its journal inside itself instead of in the `<name>-data` volume, as containers created before 10.0.13 do. Recreating it would lose the store. Back up the journal before you change anything: find it with `docker exec <name> find / -name '*.jnl' -not -path '/proc/*'`, then copy it out with the container stopped, with `docker cp <name>:<journal path> <backup folder>`;
- the container has settings that `dkg init` does not create, such as another image, port binding or network mode, an added environment variable, label or mount, a memory, CPU or open-file limit, swappiness 0, another runtime than Docker's default (`--runtime`), another `docker run` option (`--cap-add`, `--dns`, `--hostname`, `--mac-address`, `--init` and the like), a network setting other than aliases, addresses, links and driver options, or other Java options. A new container would drop them, so the command lists them instead. Settings that depend on Docker's own defaults, such as the shared memory size, are compared with the new container itself before the old one stops, and a difference puts the old container back;
- a move is under way, or an earlier one stopped part-way. The command prints the `docker` commands that put the old container back or remove it, once no other `--apply` is running.

To move a container by hand instead, for example one with settings you added yourself, keep everything it has and add the Java options:

1. Stop the node. Note what the container runs with: `docker container inspect <name>` (the image in `Config.Image`, the `127.0.0.1:<port>` binding, the `<name>-data` volume at `/data`, the restart policy, the log options, and under `NetworkSettings.Networks` any network besides `bridge`, with its aliases and the address in `IPAMConfig`). Count its statements: `curl -s 'http://127.0.0.1:<port>/bigdata/namespace/<namespace>/sparql?ESTCARD&exact=true'`.
2. Remove the container without `-v`, so that the volume stays: `docker stop -t 120 <name> && docker rm <name>`.
3. Create it again with the settings from step 1 and the Java options. For a container that `dkg init` created, that is:

   ```bash
   docker run -d --restart unless-stopped --name <name> -p 127.0.0.1:<port>:8080 \
     -e 'TOMCAT_JAVA_OPTS=-Xmx<heap>m -XX:+ExitOnOutOfMemoryError' \
     --mount type=volume,source=<name>-data,target=/data \
     --log-driver local --log-opt max-size=200m --log-opt max-file=20 \
     <image>
   ```

4. Connect it to each network besides `bridge` from step 1, with the aliases it had there (not the container's short ID, which Docker adds itself) and its address: `docker network connect --alias <alias> --ip <address> <network> <name>` (leave out `--ip` when `IPAMConfig` has no address).
5. Check the Java VM's flags, `docker exec -u tomcat <name> sh -c '"$JAVA_HOME/bin/jcmd" org.apache.catalina.startup.Bootstrap VM.flags'`, for `-XX:MaxHeapSize` (the heap in bytes, rounded up to a few MiB) and `-XX:+ExitOnOutOfMemoryError`. Count the statements again: the `rangeCount` must be the one from step 1. Then start the node.

### Blazegraph configured by hand: the graph catalog

The node keeps a catalog of the store's named graphs in memory, so that it can find a context graph's graphs without reading the store's full graph list. It is on by default for the embedded and daemon-managed Oxigraph stores and for a Blazegraph that `dkg init` provisioned.

The catalog assumes this node is the only writer of the store. For a Blazegraph URL you configure yourself (`"backend": "blazegraph"`), only you know that, so the catalog stays off until you switch it on. If this node is the only writer of the namespace, set `graphSetIndex` in the `store` block and restart the node:

```json
"store": {
  "backend": "blazegraph",
  "options": { "url": "http://127.0.0.1:9999/blazegraph/namespace/kb/sparql" },
  "graphSetIndex": true
}
```

Leave it off when another node or process writes to the same namespace. Without the catalog, every graph discovery reads the store's full graph list, which gets slower as the store grows. Give each node its own namespace where you can.

## Programmatic (DKGAgent)

When creating an agent in code, pass `storeConfig`:

```ts
import { DKGAgent } from '@origintrail-official/dkg-agent';

const agent = await DKGAgent.create({
  name: 'MyAgent',
  storeConfig: {
    backend: 'sparql-http',
    options: {
      queryEndpoint: 'http://127.0.0.1:7878/query',
      updateEndpoint: 'http://127.0.0.1:7878/update',
    },
  },
});
await agent.start();
```

