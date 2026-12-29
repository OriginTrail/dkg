# @origintrail-official/dkg

Command-line interface and daemon for DKG V10. This is the main entry point for running a DKG node — it manages the node lifecycle, exposes a local HTTP API, and provides commands for publishing, querying, and interacting with the network.

## Installation

```bash
npm install -g @origintrail-official/dkg
```

Every node can import Markdown files. PDF, DOCX, PPTX, XLSX, CSV, HTML, EPUB and
XML files need the MarkItDown converter, which current releases don't include:
without it, the node stores such a file but takes no text from it. To add it,
install `markitdown` on the node's PATH, for example with this command (it needs
Python 3.10 or newer), and restart the node:

```bash
pip install 'markitdown[pdf,docx,pptx,xlsx]'
```

**From source** (monorepo development):

```bash
pnpm build
cd packages/cli && node ./scripts/bundle-markitdown-binaries.mjs --build-current-platform
pnpm link --global --filter @origintrail-official/dkg

# Binary is now available as `dkg`
dkg --help
```

## Quick Start

```bash
# Initialize a new node (generates keys, sets up config)
dkg init

# Start the node daemon
dkg start

# Check node status
dkg status

# Create a context graph (project), write/finalize/share a KA, then publish to VM
dkg context-graph create my-project
dkg ka import-file notes --input-file data.md -c my-project
dkg ka finalize notes -c my-project
dkg ka share notes -c my-project
dkg ka publish-async notes -c my-project

# Query the knowledge graph
dkg query my-project -q "SELECT ?s ?p ?o WHERE { ?s ?p ?o } LIMIT 10"
```

## Node UI metrics collection

Operators can disable local dashboard snapshots independently from
OpenTelemetry metric export; see the
[Node UI metrics operator guide](../../docs/use-dkg/node-ui-metrics.md).

## API query admission priority

`POST /api/query` reads use the store scheduler's `background` lane by default
so slow external reads cannot consume the capacity reserved for normal node
work. Set `DKG_API_QUERY_PRIORITY=normal` before starting the daemon to restore
the previous admission behavior during a canary rollback. Invalid non-empty
values fail safe to `background` with a startup warning, and the daemon logs
the effective lane once at boot. A background query that is shed before
execution returns HTTP 503 with `Retry-After: 1` and
`code: "STORE_SCHEDULER_BUSY"`.

## Rust/Wasm semantic runtime (Phase 0)

The semantic runtime is an experimental, default-off Phase 0 gate. When
explicitly enabled, the daemon verifies the packaged Wasm hash and ABI, starts
it in a bounded Worker Thread, and requires a successful restore handshake
before continuing graph activation:

```json
{
  "semanticRuntime": {
    "enabled": true,
    "watchdogMs": 100
  }
}
```

For direct Program invocation, the operator must also select one DKG-published execution policy. Tenant-approved `programBindings` use their local binding as authority and do not require a published policy or tool offer; see [tenant Program bindings](../../docs/architecture/tenant-program-bindings.md). For direct invocation:

```json
{
  "semanticRuntime": {
    "enabled": true,
    "watchdogMs": 100,
    "operatorPolicyIri": "urn:sr:policy:operator-codex"
  }
}
```

`GET /api/semantic-runtime/resolve?contextGraphId=...&programIri=...&programLayer=vm` exposes the
effective authority used by the native Program panel: Program requirements,
operator Tool offers, the selected policy, and locally installed and enabled
adapters. `POST /api/programs/execute` requires
`{ "contextGraphId": "...", "programIri": "...", "invocationId": "<UUID>",
"programLayer": "wm|swm|vm", "executionLayer": "wm|swm|vm" }`.
It loads the Program from the explicitly selected memory layer and executes its
admitted plan in the packaged Wasm runtime. The current closed adapter registry supports
`agent/investigate@1` through Codex or the configured OpenAI-compatible LLM;
undeclared or unavailable effects fail closed.

A successful response is returned only after the exact LLM output and its
SHA-256 hash have been stored as an `sr:Execution` Knowledge Asset in the
selected layer of the same Context Graph. The response contains `executionIri`,
`executionLayer`, and `persisted: true`; `executionUal` is present only for VM.
Reusing the same invocation UUID resumes the durable effect journal and does
not repeat an already completed LLM call. A retry cannot change either layer.

## RDF file input

Commands with `--file` accept N-Quads (`.nq`), N-Triples (`.nt`), Turtle (`.ttl`),
TriG (`.trig`), JSON quad arrays (`.json`), and JSON-LD (`.jsonld`). JSON-LD
supports inline `@context`, lists, named graphs and typed/language literals.
Relative identifiers resolve against the input file's `file:` URL unless an
inline `@base` overrides it. Expansion that would discard statements fails.

JSON-LD named graphs can be stored in Working Memory with `dkg ka create --no-finalize`.
A default-finalizing create rejects them before contacting the daemon: sealing, SWM
sharing and VM publication do not yet preserve named-graph identity. Rewrite the
document into the default graph to use those transitions.

JSON-LD ingestion does not fetch remote contexts or `@import` URLs. Embed the
required context inline before importing a file. Existing simple quad arrays
remain supported in both `.json` and `.jsonld` files.

## Async queue settings

The async share and publish queues need no changes on most nodes. The four
settings an operator might change are the store control path, write preflight
sharing, share retries and finished-job cleanup. Each is read once at daemon
start. Their defaults, how to change them and the log line that confirms each
are in [Async Queue Operations](../../docs/use-dkg/async-queue-operations.md).

## PCA-funded publishing attribution

A wallet registered as a Publishing Conviction Account (PCA) agent may
sign for another node’s account. For example, a wallet on node 11 can
publish with a claim of 11 and use PCA 77 designated to node 22. The wallet
pays gas. The claim identifies the publisher in the transaction. Committed
publishing allocation follows the account’s schedule for node 22. Adding an
agent changes who may spend the PCA’s budget and leaves that schedule intact.

For an ordinary confirmed PCA-funded publish, `dkg ka publish --json` and the
synchronous VM publish response expose `publishAttribution` next to the
confirmed `convictionCostCovered`. The signer wallet, signer identity and
publisher claim can differ. Check `publisherDiffersFromPrimary` for a
mismatch. This is advisory and does not reject sponsored publishing.

IDs are decimal strings. A primary node of zero means no designation.
`allocationNode` is null when no node is designated, historical reads are
unavailable, or a re-designation in this epoch makes the previous recipient
unknown. Check `allocationStatus` to distinguish these cases. Creation seeds
the current epoch. A later primary-node change takes effect next epoch.
Receipt recovery and older nodes can omit the diagnostic fields.

## Running a Core Node (relay operator)

Set `enableRelayServer` in `config.json` and restart the daemon to choose
whether this node accepts circuit relay v2 reservations. Set it to `false`
to run a Core without serving relay traffic, or `true` to serve explicitly
on a publicly reachable host. Use JSON booleans. When omitted or `null`, Core
serves and Edge does not. Any other value logs a warning at startup and keeps
that role default. This preserves the existing relay fleet for peers behind NAT.
Serving consumes connection slots and bandwidth. Capacity limits bound
reservations but do not provide a peer allowlist.

The `relay` setting chooses upstream relays. Setting it to `"none"` does
not disable the local server. A profile's `relayAddress` describes an upstream
route. The separate `relayCapable` setting controls the on-chain hint. Set
it to `false` when retiring an advertised relay to withdraw that hint.
Omitting it leaves the chain untouched. An explicit server opt-out together
with `relayCapable: true` is rejected at startup.

### Capacity tuning

Default capacity is **1024 simultaneous reservations**. From that single knob
we derive all the other relay-related libp2p limits at a 1:2 ratio (HOP/STOP
stream caps, `connectionManager.maxConnections`) so capacity=1024 → 2048
streams + 2048 max conns. Override via the `relayServerCapacity` field in
`DKGNodeConfig` (config.json) when you want to scale up for big iron or down
for resource-constrained hosts (a Raspberry Pi runs comfortably at 256-512).

```jsonc
{
  "nodeRole": "core",
  "enableRelayServer": true,
  "relayServerCapacity": 1024,   // default; bump or shrink as needed
  // ...
}
```

### Required `ulimit -n`

Each open libp2p connection costs one file descriptor. With the default
capacity and a 1:2 multiplier, the daemon needs **at least `max(4096,
maxConnections × 2)` file descriptors** (equivalently `max(4096, capacity × 4)`
since `maxConnections = capacity × 2`). The 4096 floor accounts for SQLite,
log files, the daemon HTTP server, and other non-libp2p fd consumers.

| `relayServerCapacity` | derived `maxConnections` | recommended `ulimit -n` |
|---|---|---|
| 256  (Pi-class)        | 512  | 4096 (floor wins) |
| 1024 (default)         | 2048 | 4096 (floor wins) |
| 2048                   | 4096 | 8192 |
| 4096 (big iron)        | 8192 | 16384 |

The daemon checks the host's `RLIMIT_NOFILE` at startup and emits an
operator-facing warning if the soft limit is below the recommended value.
**Without the bump, the kernel will reject new `socket()` calls with
`EMFILE` once the daemon hits the host limit, manifesting as silent peer
rejections rather than a crash** — fix it preemptively:

| Deployment shape | How to bump |
|---|---|
| Shell session | `ulimit -n 4096` before `dkg start` |
| systemd unit | `LimitNOFILE=4096` in the `[Service]` block |
| Docker | `--ulimit nofile=4096:4096` |
| Kubernetes | Configure at the **container runtime**, not in the pod spec — `nofile` is an rlimit, not a kernel sysctl, so `securityContext.sysctls` will NOT raise it. Set `LimitNOFILE` in the containerd / CRI-O runtime config (e.g. `[plugins."io.containerd.grpc.v1.cri".containerd.runtimes.runc.options].LimitNOFILE = 4096`), or use a `RuntimeClass` whose underlying runtime has the bump baked in. Confirm with `kubectl exec <pod> -- sh -c 'ulimit -n'`. |

To verify the live daemon's effective limit, look for the startup log line
`[dkg-core] relay server: ulimit -n soft=<N> >= recommended <M>, ok` (or the
WARN equivalent if the host needs tuning).

## Operator relays (rc.9 PR-7)

By default every daemon reserves on the public testnet relay set declared in
`network/<env>.json#relays`. The public set is enough for reliable chat /
skill / query traffic; operators who run their own relay infrastructure can
prioritise their own relays via `--relay-preferred` (CLI) or the
`preferredRelays` config field (persistent).

### Standing up your own relay

1. **Provision a small cloud VM.** 1 vCPU + 1 GiB RAM + 20 GiB disk is plenty
   for a relay-only node. Public IP + ports `4001/tcp` open. AWS t4g.small,
   Hetzner CPX11, GCP e2-micro all work.

2. **Install + init DKG** as you would for any other node (see "Quick Start"
   above).

3. **Switch the role to relay-server.** Edit `~/.dkg/config.json`:

   ```jsonc
   {
     "name": "my-relay-eu",
     "nodeRole": "core",            // enables circuit-relay-v2 server
     "relayServerCapacity": 1024,   // tune per the capacity table above
     "announceAddresses": [
       "/ip4/<your-public-ip>/tcp/4001"
     ]
   }
   ```

4. **Bump `ulimit -n`** per the table in "Required `ulimit -n`" above.

5. **Start the daemon and capture the relay's multiaddr** from the startup
   log. It will look like:

   ```
   /ip4/<public-ip>/tcp/4001/p2p/12D3KooWMyRelayPeerId...
   ```

   This is the string you share with your other nodes.

6. **Wire it up on every node that should prefer your relay:**

   ```bash
   dkg start --relay-preferred /ip4/<public-ip>/tcp/4001/p2p/12D3KooW...
   ```

   Or persistently in each node's `~/.dkg/config.json`:

   ```jsonc
   {
     "preferredRelays": [
       "/ip4/203.0.113.10/tcp/4001/p2p/12D3KooWMyRelayEU...",
       "/dns4/relay-us.example.com/tcp/4001/p2p/12D3KooWMyRelayUS..."
     ]
   }
   ```

### Recommended infrastructure

- **2–3 relays in geographically distinct regions.** A two-relay topology
  (EU + US) gives 100% uptime tolerance to single-region outages; three
  (EU + US + APAC) lets you survive an entire cloud-provider failure.
- **Restart policy.** systemd `Restart=always` (or the equivalent for your
  init system). The local relay watchdog handles transient libp2p failures,
  but a daemon crash needs OS-level restart.
- **Monitoring.** Probe `/api/peer-info` (rc.9 #533) every 30s; alert on
  `currentReservations.length == 0` for more than 5 minutes (means the
  relay is technically running but holding no client reservations — usually
  a port-forward / NAT issue).
- **Backups.** A relay holds no application state — `~/.dkg` is reconstructible
  from `dkg init`. The only persistent artifact you care about is the libp2p
  peer key (`~/.dkg/key`); back it up if you want the same multiaddr after a
  VM rebuild.

See [`docs/messenger-operator.md`](../../docs/messenger-operator.md) for the
full operator-side guide (debugging stuck outbox entries, reading `/api/slo`
once it lands in rc.9 PR-12).

## Edge tuning

### Multi-reservation (NAT'd nodes)

By default an edge node behind NAT holds **3 simultaneous circuit-relay
reservations** instead of the single reservation it used to hold. Three
gives N-2 tolerance — two relays can blink concurrently and incoming
dialers still find a working circuit. Override with `relayReservationCount`
in `config.json` when you want to dial up tolerance (max 16) or strip back
down to 1 for the legacy behavior.

```jsonc
{
  "nodeRole": "edge",
  "relayPeers": [
    "/dns4/relay-a.example.com/tcp/4001/p2p/12D3Koo...",
    "/dns4/relay-b.example.com/tcp/4001/p2p/12D3Koo...",
    "/dns4/relay-c.example.com/tcp/4001/p2p/12D3Koo..."
  ],
  "relayReservationCount": 3   // default; cap is 16
}
```

The knob is:
- **Edge-only**. Core / relay-server nodes don't multi-reserve through
  other relays — they have public addresses for incoming traffic. The
  daemon's CLI fallback supplies `network.relays` to both core and edge
  by default, so without this gate every core node would also push 3
  `/p2p-circuit` listen addrs and consume relay slots network-wide.
  When set on a core node the value is ignored with a warning.
- **Clamped to `relayPeers.length`**. Requesting more reservations than
  there are configured relays can't deliver the documented tolerance
  and just queues an unattainable target. The clamp emits a warning so
  the misconfig is visible.
- **Ignored when no `relayPeers` are configured** (a node not behind NAT
  doesn't need reservations). Invalid values (0, negative, fractional,
  non-numeric, > 16) fall back to the default with a warning.

Reservation renewal is **automatic** — libp2p refreshes each reservation 5
minutes before its 2-hour TTL expires, so no application-level renewal
loop is required. The local relay watchdog handles the harder failure
modes auto-renewal can't recover from:

- a fully-dropped relay connection (TCP RST, NAT pinhole expiry, ISP
  routing flap), and
- per-relay reservation loss when multi-reservation is enabled (e.g. a
  refresh that returns an error and removes the slot without retrying
  on the same relay) — without this, N reservations would silently
  degrade to N-1 and stay there until restart.

## Commands

| Command | Description |
|---------|-------------|
| `dkg init` | Interactive setup — node name, role, relay |
| `dkg start [-f]` | Start the node daemon (HTTP API + P2P); `-f` runs in foreground |
| `dkg stop` | Graceful daemon shutdown |
| `dkg status` | Node health, peer count, identity |
| `dkg logs` | Tail the daemon log |
| `dkg debug cpu-profile [--seconds <n>]` | Record a CPU profile of the running node (node-admin token; 10 s default, 60 s max) and print where the node wrote it |
| `dkg peers` | List connected peers and transport info |
| `dkg peer info <peer-id>` | Inspect a peer's identity and addresses |
| `dkg send <name> <msg>` | Encrypted direct message to a peer |
| `dkg chat <name>` | Interactive chat with a peer |
| `dkg context-graph create <id>` | Create a local context graph (project) |
| `dkg context-graph register <id>` | Register an existing CG on-chain (unlocks Verifiable Memory) |
| `dkg context-graph list` | List subscribed context graphs |
| `dkg context-graph add-agent <id> --agent <addr>` | Add an agent to a curated CG allowlist |
| `dkg context-graph subscribe <id>` | Subscribe to a CG without creating it |
| `dkg knowledge-asset ...` / `dkg ka ...` | First-class Knowledge Asset lifecycle namespace |
| `dkg ka create <name> -c <cg> [--input-file <rdf>] [--share]` | Create a WM draft; optionally write/finalize/share in one call without VM publish |
| `dkg ka write <name> -c <cg> --input-file <rdf>` | Append RDF payload quads into WM |
| `dkg ka import-file <name> -c <cg> --input-file <file>` | Import a document into WM through extraction |
| `dkg ka extraction-status <name> -c <cg>` | Check document extraction status |
| `dkg ka finalize <name> -c <cg>` | Seal a WM draft; existing root-scoped SWM assets remain read-only |
| `dkg ka share <name> -c <cg>` | Share finalized WM to Shared Working Memory (the whole Knowledge Asset) |
| `dkg ka share-async <name> -c <cg>` | Enqueue async WM-to-SWM share |
| `dkg ka share-jobs [--context-graph-id <cg>] [--state <states>] [--limit <n>] [--json]` | List async SWM share jobs (the complete list, or up to `--limit`). `--page-size <n>` and/or `--cursor <cursor>` print one page instead, and `--all [--page-size <n>]` pages through every job; `--limit` cannot be combined with a paging flag, nor `--all` with `--cursor` ([Listing async jobs](../../docs/references/cli.md#listing-async-jobs)) |
| `dkg ka publish <name> -c <cg>` | Synchronously publish an already finalized and fully shared KA from SWM to VM |
| `dkg ka publish-async <name> -c <cg> [--publisher-node-identity-id 0]` | Enqueue VM publish for an already finalized and fully shared KA |
| `dkg ka pull-from <name> -c <cg> --layer swm\|vm` | Seed WM from SWM or VM |
| `dkg ka discard <name> -c <cg>` | Discard a WM draft |
| `dkg ka query <name> -c <cg>` | Read KA WM quads |
| `dkg ka history <name> -c <cg>` | Show KA lifecycle state/history |
| `dkg ka list-open-private [--json]` | List the KAs on this node whose private part every node may read |
| `dkg assertion ...` | Compatibility aliases for older assertion-oriented workflows |
| `dkg verify <batchId>` | Propose M-of-N verification for a published batch |
| `dkg endorse <ual>` | Endorse a published Knowledge Asset |
| `dkg query [cg] -q <sparql>` | SPARQL query against the local store |
| `dkg query-remote <peer>` | Query a remote peer's knowledge store |
| `dkg subscribe <cg>` | Subscribe to a context graph and sync its data |
| `dkg sync` | Catch up on data from peers |
| `dkg index [directory]` | Index a code repository into the dev-coordination CG |
| `dkg publisher ...` | Inspect/control async publisher jobs and wallets; `publisher publish-async` remains an operational alias for `ka publish-async`; `publisher jobs` pages with the same `--page-size`/`--cursor`/`--all` |
| `dkg auth show` | Display the current API auth token |
| `dkg auth rotate` | Generate a new API auth token |
| `dkg wallet` | Show operational wallet addresses and balances |
| `dkg set-ask <amount>` | Set the node's on-chain ask (TRAC per KB·epoch) |
| `dkg openclaw setup` | Install and configure the OpenClaw adapter |
| `dkg llm [prompt...]` | Ground a local OpenAI-compatible model in the DKG MCP tools; no prompt starts interactive chat |
| `dkg update` | Update the node software from npm (blue-green slots for Core nodes) |
| `dkg rollback` | Roll back to the previous software slot |

Graceful shutdown keeps a 15-second hard-stop safety budget by default. Nodes
that must drain longer RPC callbacks may set `DKG_SHUTDOWN_HARD_TIMEOUT_MS` to
an integer from `5000` through `300000` before `dkg start`. Invalid, blank,
fractional, or out-of-range values fail startup; the watchdog cannot be
disabled through this setting.

Run `dkg <command> --help` for per-command options.

### Local LLM over DKG MCP

Start a supported OpenAI-compatible local endpoint with llama.cpp or Ollama,
then run:

```bash
# Interactive, read-only by default
dkg llm --interactive --model local-model

# One-shot query-catalog discovery against a selected Context Graph
dkg llm --project my-project "Which saved queries are available?"

# Ollama example (llama.cpp remains available on the default port 8080)
dkg llm --interactive \
  --llama-url http://127.0.0.1:11434/v1/chat/completions \
  --model qwen3:8b
```

The existing `--llama-url` option accepts either backend. The daemon and Node
UI use the equivalent `DKG_LLM_URL`, `DKG_LLM_MODEL`, and
`DKG_LLM_BACKEND=ollama` environment variables.
Before using Ollama, complete the full guide's canonical
[Ollama setup procedure](../../docs/use-dkg/local-llm.md#install-and-run-ollama);
package quickstarts intentionally do not duplicate its operating policy.

`--project` explicitly pins the LLM session; inherited `DKG_PROJECT` and the
MCP config's first Context Graph are not silent agent scopes. Without a pin,
name the exact Context Graph in each scoped request. Catalog selectors retain
the graph scope of the `dkg_query_catalog_list` evidence that returned them.

Each turn receives at most eight relevant MCP schemas and 18,000 serialized
schema bytes by default instead of the complete tool surface. Relevance is
ranked from the live MCP tool names, descriptions, and input schemas; use
`--max-tools` and `--max-tool-json-bytes` to change the bounds. The command
validates tool arguments, permits one repair retry, bounds chat history, and
writes a redacted owner-only text trace under `<DKG_HOME>/logs/local-llm`.

Mutation tools are unavailable unless the operator passes `--allow-write`;
even then, the prompt must explicitly request the mutation. Extra MCP adapters
can be loaded with `--adapter`. `--domain-profile profile.json` supplies its
literal routing keywords, read/write tool ranking hints, and system-context
addendum without adding domain IDs or benchmark answers to the built-in core.
For small experiments, `--tool` and `--system-context-file` expose the same
seams separately.

NPM/dist-tag auto-update is the recommended production path. Advanced Core nodes
can opt into daemon-polled git updates with `autoUpdate.source: "git"`,
`repo`, and `branch` or `ref` in `~/.dkg/config.json`; git mode builds from
source in the inactive blue-green slot and rollback is limited to already-built
slots.

Async publisher wallets need valid keys and native gas. Register the wallet as a PCA agent or fund TRAC for direct spend before expecting jobs to publish successfully. An on-chain node identity is optional publisher-node attribution; identity `0` is valid no-attribution mode. See [Async Publisher Wallets](../../docs/use-dkg/async-publisher-wallets.md).

## Source Workers

`dkg source-worker run --config <path>` runs a generic polling worker from a
JSON config file. Treat that config as sensitive operator material, equivalent
to the daemon's `auth.token`: it contains `daemonToken` and names a
`handlerModule` that the CLI dynamically imports and executes in the worker
process. Store it with the same access controls as `auth.token`, and do not
commit it to a repository.

Handler modules export `createSourceWorkerDeps(context)`, returning
`getFingerprint` and `processSource`. `getFingerprint(source)` is the content
identity contract for the worker: source content changes that affect emitted
triples/assets must produce a different fingerprint, while unchanged source
content must keep the same fingerprint across runs. Do not include wall-clock
time, random values, transient job status, or other polling noise in the
fingerprint.

Minimal config shape:

```json
{
  "pollIntervalMs": 60000,
  "stateFile": "./state/source-worker.json",
  "daemonUrl": "http://127.0.0.1:9200",
  "daemonToken": "<contents of auth.token>",
  "handlerModule": "./handlers/source-worker.mjs",
  "handlerExport": "sourceWorker",
  "sources": [{ "id": "source-1" }]
}
```

The handler module is loaded from the config file's directory:

```js
export const sourceWorker = {
  createSourceWorkerDeps({ knowledgeAssets }) {
    return {
      async getFingerprint(source) {
        return source.contentHash;
      },
      async processSource(source, fingerprint) {
        const name = `source-${source.id}`;
        const share = await knowledgeAssets.createAndShare(
          source.contextGraphId,
          name,
          source.quads,
          { subGraphName: source.subGraphName }
        );
        const publish = await knowledgeAssets.publishAsync(
          source.contextGraphId,
          name,
          { subGraphName: source.subGraphName }
        );
        const jobId = publish.jobId;
        return {
          sourceId: source.id,
          skipped: false,
          jobIds: [jobId],
          jobStatuses: { [jobId]: "queued" },
          status: "queued",
          nextState: {
            fingerprint,
            assertionName: name,
            shareOperationId: share.shareOperationId,
            intentKey: publish.intentKey,
            lastStatus: "queued",
            lastJobIds: [jobId],
            lastJobStatuses: { [jobId]: "queued" }
          }
        };
      },
    };
  },
};
```

The worker state file is updated with a same-directory temp-file write, file
fsync, atomic rename, and parent-directory fsync where supported so a crash does
not truncate the previous state file.

## HTTP API

When the daemon is running, it exposes a local HTTP API (default: `http://localhost:9200`). Key endpoint groups:

- `GET /api/status`, `GET /api/info` — node status and health
- `POST /api/agent/register` (node-admin token), `GET /api/agent/identity` — agent identity
- `POST /api/context-graph/create`, `/register`, `/invite`, `GET /api/context-graph/list` — context graph management
- `POST /api/knowledge-assets`, `/{name}/wm/write`, `/{name}/swm/share`, `/{name}/vm/publish`, `/{name}/vm/publish-async`, `/{name}/wm/discard`, `/{name}/wm/import-file`, `GET /api/knowledge-assets/{name}` — named knowledge asset lifecycle
- `POST /api/query`, `POST /api/query-remote` — SPARQL querying
- `POST /api/endorse`, `POST /api/verify`, `POST /api/update` — Verifiable Memory trust operations
- `GET /api/peers`, `GET /api/connections`, `GET /api/agents` — network introspection
- `GET /api/wallets/balances`, `GET /api/chain/rpc-health` — wallet and chain health (with the node-admin token also the wallet addresses, and the scheme and host of the RPC endpoint)
- `GET /api/operations`, `GET /api/failed-operations`, `GET /api/error-hotspots`, `GET /api/query-history`, `/api/saved-queries` — operation and query records (node-admin token)
- `GET /api/slo`, `GET /api/replication/{per-cg,timeline,cursors,events}` — delivery counters and replication records (node-admin token)
- `GET /api/diagnostics/backpressure` — node-admin scheduler pressure snapshot
- `POST /api/diagnostics/cpu-profile` — node-admin CPU profile of the daemon's main thread, written to `<DKG home>/diagnostics` ([Troubleshooting](../../docs/use-dkg/troubleshooting.md#slow-or-stalled-node-record-a-cpu-profile))
- `POST /api/knowledge-assets/{name}/swm/share-async`, `GET /api/knowledge-assets/swm/share-jobs`, `GET /api/publisher/jobs`, `GET /api/publisher/stats` — async share and publish queues (client contract: [Async Share and Publish Jobs](../../docs/build/async-jobs.md); paging: [Listing async jobs](../../docs/references/api.md#listing-async-jobs))
- `GET /api/events` — Server-Sent Events stream for real-time notifications

Who may call a route is in one table, `src/daemon/route-access.ts`. A new route needs a row there: without one it answers only the node operator. A [route plugin](#route-plugins) declares its own rows.

`GET /api/info` retains its legacy `chain.rpcUrl`, `chain.rpcUrls`, and
`chain.hubAddress` keys for response-shape compatibility. RPC endpoint values
are never returned (`rpcUrl` is `null`, `rpcUrls` is empty, and
`rpcEndpointsRedacted` is `true`) because configured URLs can contain provider
credentials. The public Hub contract address remains available, while
`rpcEndpointCount` reports the number of configured endpoints.

> The V9 `GET /api/apps` endpoint (and the `/apps/*` iframe host) was retired in
> V10 along with the installable apps framework — the daemon now returns
> `410 Gone` on those paths. See [Extending the Node](#extending-the-node) below.

All endpoints (except public paths like `/api/status`, `/api/chain/rpc-health`, and `/.well-known/skill.md`) require an API token via `Authorization: Bearer <token>` header.

`GET /api/diagnostics/backpressure` specifically requires the node-level admin
token; agent-scoped tokens cannot inspect node-wide scheduler work. See
[Monitor Store and Queue Pressure](../../docs/use-dkg/backpressure-observability.md)
for state definitions, log behavior, metrics, and response safety boundaries.

The full API surface — including request bodies, response shapes, and error codes — is documented in [`skills/dkg-node/SKILL.md`](./skills/dkg-node/SKILL.md).

## Local Benchmarks

The live publish/get benchmark measures four operation timings against a running
DKG daemon: synchronous publish end-to-end latency, async lifecycle publish
request latency, async job completion/finalization latency, and SPARQL get
latency for the published benchmark content.

Prerequisites:

- Start a node with `dkg start`.
- Use a context graph that is safe for benchmark writes and publish costs.
- Ensure the async publisher is enabled when measuring async completion:
  `dkg publisher enable`.
- For local daemon targets, use normal discovery or `DKG_API_PORT`; the command
  loads the local auth token from `DKG_HOME`. For non-loopback `--api-url`
  targets, pass `--auth-token` or `DKG_AUTH_TOKEN` explicitly.

Run from the repository after building the CLI package:

```bash
pnpm --filter @origintrail-official/dkg build
```

```bash
pnpm --filter @origintrail-official/dkg benchmark:publish-async-get -- \
  --context-graph-id my-project \
  --repeat 30 \
  --warmups 3 \
  --payload-size 10kb \
  --output-format json
```

Useful environment variables mirror the flags: `DKG_BENCH_CONTEXT_GRAPH_ID`,
`DKG_BENCH_REPEAT`, `DKG_BENCH_WARMUPS`, `DKG_BENCH_TIMEOUT_MS`,
`DKG_BENCH_PAYLOAD_SIZE`, `DKG_BENCH_FIXTURE`, `DKG_BENCH_OUTPUT_FORMAT`,
`DKG_BENCH_POLL_INTERVAL_MS`, `DKG_API_PORT`, `DKG_API_URL`, and
`DKG_AUTH_TOKEN`.

`--payload-size` and `DKG_BENCH_PAYLOAD_SIZE` accept raw bytes or generated-size
labels such as `10kb`, `100kb`, `2mb`, and `200mb`. The repository ESBench suite
uses those four generated sizes by default.

The output includes per-operation timing records and summary rows for
`syncPublish`, `asyncEnqueue`, `asyncCompletion`, and `get`. Each summary reports
count, success count, failure count, min, max, mean, median/p50, and p95. Failure
records include operation, iteration, error message, root entity, marker, context
graph, and a reproduction command. Warmups are excluded from summaries.

The repository-level ESBench workflow for this same benchmark feature is
documented in the repository's
[`bench/README.md`](../../bench/README.md).
It uses a deterministic layered DKG client, not a live daemon, so the generated
reports avoid auth tokens and local node paths.
`pnpm bench:html` writes the combined ESBench report plus one focused HTML page
for each benchmark flow and payload size. The full default matrix includes the
`200mb` scene; set `DKG_ESBENCH_PAYLOAD_SIZES=10kb` or another comma-separated
subset while doing quick local smoke checks:

- get/read retrieval
- synchronous publish with finalization
- asynchronous publish enqueue and finalization
- upload payload to local working memory
- lift local working memory to shared working memory

### SWM Large-Payload Benchmark

The live SWM large-payload benchmark is aimed at replication and storage
amplification regressions. It writes large public literals through every node in
a running devnet, waits until every node can query every benchmark payload from
shared working memory, and verifies that the run did not create
`dkg:publicStagedQuads` snapshot literals in SWM metadata.

For the 5-node, 500 MiB regression case, start or reuse a 5-node devnet and run:

```bash
pnpm bench:swm-large-payload -- \
  --ports 19101,19102,19103,19104,19105 \
  --payload-mib-per-node 100 \
  --chunk-mib 0.5 \
  --output bench/results/swm-large-payload-500mib.json
```

Use `--auth-token`, `--auth-token-file`, or `DKG_BENCH_AUTH_TOKEN` when the
target nodes require bearer auth. The final JSON includes per-node payload
counts, write timing summaries, replication polls, metadata counts for
`shareOperationId`, `rootEntity`, and `publishedAt`, the global
`publicStagedQuads` delta, and an appended log scan for known
Oxigraph/GossipSub failure signatures when a devnet directory is available.

### SWM Triple-Volume Benchmark

The live SWM triple-volume benchmark is aimed at Oxigraph graph/index scale,
not large literal storage. It writes many small triples through every node in a
running devnet, waits until every node can count all replicated benchmark
triples from shared working memory, and stores a JSON report with write timing,
replication polls, sample triples, and log-scan results.

For a 5-node run targeting roughly 1 GiB of serialized N-Quad triples per node:

```bash
DEVNET_SWM_SYNC_ON_CONNECT=0 ./scripts/devnet.sh start 5
pnpm bench:swm-triple-volume -- \
  --ports 20101,20102,20103,20104,20105 \
  --target-gib-per-node 1 \
  --triples-per-write 1000 \
  --write-concurrency 5 \
  --output bench/results/swm-triple-volume-1gib-per-node.json
```

The target is based on estimated serialized N-Quad bytes for generated triples.
This benchmark can be much harder on local Oxigraph than the large-literal
benchmark because every triple and index entry still lives in the RDF store.
`DEVNET_SWM_SYNC_ON_CONNECT=0` avoids a peer-connect catch-up storm during bulk
write runs; live SWM gossip still replicates new writes. The report also checks
that per-operation public snapshots are stored as disk refs, not Oxigraph
snapshot graphs or `dkg:publicStagedQuads` literals.

For throughput-drop diagnosis, add `--max-writes <count>` to stop at a smaller
partial run and leave diagnostics enabled. The JSON report records interval
throughput, write latency percentiles, per-node `store.nq`/snapshot/log/process
samples, and appended daemon-log counters. A Markdown summary is written to
`<output>.analysis.md` by default, or to `--analysis-output <path>`.

## MCP integration registry entries

For an MCP entry, `install.supportedClients` lists clients for manual setup.
Use `cursor`, `claude-desktop` or `claude-code` when the server supports them.
The CLI renders an `mcpServers` block and suggests config locations for the
declared desktop clients. It leaves existing client files unchanged.

The schema value `dkg-node` is intent only. The daemon does not register
or run a server from this field. For an entry listing only `dkg-node`,
confirm client compatibility with its author, then merge the server entry
into Cursor or Claude Desktop manually. In this case the CLI keeps the
local token out of the example. Only supply a token to a server you trust.

## MCP client config updates

`dkg mcp setup` and `dkg mcp uninstall` preserve existing config permissions,
ACLs and extended attributes when replacing a config. On Linux, updating an
existing file requires GNU coreutils `cp` (or `gcp`) with `--preserve` and xattr
support. Minimal BusyBox installations must install `coreutils`, for example
`apk add coreutils` on Alpine. The CLI checks the capability before writing and
leaves the original file unchanged when it is unavailable. macOS uses its system
metadata-preserving copy. Windows uses Windows PowerShell and the native file
replacement API, preserving the existing access policy before writing contents.
Windows-side targets selected from WSL use that same Windows mechanism through
`wslpath` and Windows PowerShell; Linux-native targets retain Linux metadata.

## Extending the Node

The V9 "installable apps" framework (iframe-hosted third-party UIs loaded from
`node_modules` with a `dkgApp` manifest) was retired in V10 to shrink the
security surface and simplify the daemon. The supported extension surface is now
the `dkg integration` CLI (see `packages/cli/src/integrations/`), which installs
trusted `cli` / `mcp` integrations from a registry with npm provenance
verification.

### Route plugins

Route plugins are an in-process extension hook for fork operators who need to
add custom HTTP routes to the daemon without patching upstream. They are
distinct from the `dkg integration` system: integrations are third-party
packages installed by end-users from a registry, while route plugins are
loaded from a fork's own configured module paths and run inside the daemon's
own request loop with access to the same `RequestContext` that built-in
routes receive.

A plugin is a module exporting an object matching this shape:

```ts
import type { RoutePlugin } from '@origintrail-official/dkg/daemon/plugin-api';

export const plugin: RoutePlugin = {
  name: 'my-fork-routes',
  routes: [{ methods: 'GET', path: '/my-fork/hello', access: 'token' }],
  async handle(ctx) {
    if (ctx.url.pathname === '/my-fork/hello') {
      ctx.res.statusCode = 200;
      ctx.res.end('hi');
    }
  },
};
```

`routes` lists what callers other than the node operator may use. For an
agent-scoped token `handle` is called on these routes alone, and any other path
is answered with `404`. **A plugin without `routes` answers the node operator
only**, and the daemon's log says so at startup
(`route-plugin-operator-only`). Each row has `methods` (one, or several with a
space between them), a `path` (`:name` for one segment, a `*` at the end for one
or more) and `access`:

- `token`: any accepted token;
- `graphRead`: the handler answers for the graphs its caller may read, for
  example by passing the caller's address to `ctx.agent.query`;
- `owner`: the handler acts for the owner of what the request is about.

The row lets the request in; the handler makes the finer decision, from
`ctx.requestIdentity.principal`. A plugin written for an earlier release needs
its `routes` before agents can use it again.

Plugins are wired into the daemon via `~/.dkg/config.json`:

```json
{
  "routePlugins": [
    "/opt/my-fork/plugins/my-fork-routes.js",
    "@my-fork/dkg-extra-routes"
  ]
}
```

Each entry is either:

- An **absolute filesystem path** to a built plugin module — loaded
  directly via `pathToFileURL` + dynamic `import()`.
- A **resolvable package name** (`@scope/name` or `name`) — resolved by
  Node's ESM resolver first (`await import(spec)`, which honours both
  `import` and `default` conditions in the package's `exports` map). If
  ESM **resolution** fails because the package's `exports` map matches
  no ESM condition (e.g. a CJS-only package whose `exports` declares
  only a `require` condition), the loader falls back to
  `createRequire(import.meta.url).resolve(spec)` and re-imports the
  resolved file URL. ESM **runtime** failures — a `SyntaxError` in the
  ESM source, a missing transitive import inside the loaded ESM, a
  rejected top-level `await` — are NOT rescued by CJS; they bubble up
  as `route-plugin-load-failed` so plugin authors actually see their
  broken ESM build instead of getting a silent CJS sidestep.

**Relative paths** (`./foo`, `../foo`) are explicitly rejected — Node's
dynamic import would otherwise resolve them relative to the loader's
source file inside `packages/cli/dist/daemon/`, not relative to
`~/.dkg/config.json`. Use an absolute path or a package name instead.

On path collisions the first plugin listed in `routePlugins` wins: the
dispatcher invokes plugins in array order and stops at the first one that
writes a response, so earlier entries shadow later ones for the same path.

#### ESM-only public API

`@origintrail-official/dkg/daemon/plugin-api` is published as **ES Modules
only** — the `exports` block in `package.json` intentionally declares only
an `import` condition (no `require`, no `default`). ESM plugins consume the
helpers directly:

```ts
import { jsonResponse, readBody } from '@origintrail-official/dkg/daemon/plugin-api';
```

The loader itself supports CommonJS plugin **modules** (the orchestrator's
loader honours `module.exports`, `module.exports.plugin`, and ESM
`default`/`plugin` named exports — see `plugin-loader.ts`), so a CJS plugin
still loads fine. The narrow gap is only synchronous `require()` of the
public helper module from CJS code. From a CommonJS plugin, load the
helpers with dynamic import inside an async function instead:

```js
// my-cjs-plugin.cjs
module.exports.plugin = {
  name: 'cjs-plugin',
  async handle(ctx) {
    const { jsonResponse, readBody } = await import(
      '@origintrail-official/dkg/daemon/plugin-api'
    );
    if (ctx.url.pathname === '/my-fork/echo') {
      const body = await readBody(ctx.req);
      return jsonResponse(ctx.res, 200, { received: body });
    }
  },
};
```

This is by design: the CLI package is `"type": "module"` end-to-end and
ships only ESM build artifacts under `dist/`, so an `exports` `require`
condition pointing at the same `.js` files would put us in the "require
ESM" mode that is unreliable across Node versions. Plugin authors who
write CommonJS use the one-line `await import()` workaround above.

See [`docs/adr/0001-daemon-route-plugins.md`](../../docs/adr/0001-daemon-route-plugins.md)
for the design rationale, threat model, and stability guarantees.

## Internal Dependencies

- `@origintrail-official/dkg-agent` — agent runtime, wallet, publishing, querying
- `@origintrail-official/dkg-core` — P2P node, memory model, event bus
- `@origintrail-official/dkg-publisher` — publish pipeline (SWM → VM)
- `@origintrail-official/dkg-storage` — triple-store adapters
- `@origintrail-official/dkg-chain` — blockchain abstraction
- `@origintrail-official/dkg-node-store` — durable protocol state (outbox, sync checkpoints, cursors, KA numbers, chain log) the daemon composes
- `@origintrail-official/dkg-node-ui` — web dashboard serving

Tenant-configured invoke-only operations can load a pinned Program from a separate Context Graph while keeping the data graph private. See [tenant Program bindings](../../docs/architecture/tenant-program-bindings.md) for setup, API calls, activation and revocation.
