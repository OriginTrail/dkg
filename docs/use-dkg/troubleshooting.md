---
status: current
version: v10
audience: human+agent
doc_type: how-to
description: "Fix common DKG node problems with the daemon, sign-in, memory writes, slow jobs and agent connections, and find out where to get help."
---

# Troubleshooting

Start with the narrowest check that proves the failing layer.

## Daemon

```bash
dkg status
dkg logs
curl http://127.0.0.1:9200/api/status
```

## Auth

```bash
TOKEN=$(dkg auth show)
curl -H "Authorization: Bearer $TOKEN" http://127.0.0.1:9200/api/agent/identity
```

401 means no usable token. 403 means the caller is recognized but not allowed to perform that operation.

## Memory writes

- Verify the target Context Graph exists.
- Verify the sub-graph exists before targeting it.
- Query the Knowledge Asset before sharing.
- Finalize (seal) the Knowledge Asset, then share it to SWM before publishing to VM (VM publish requires a finalized Knowledge Asset present in SWM).
- Check wallet funding before on-chain finality.

## Slow async share or publish, retryable `503`s

- A `503` with `retryable: true` from `share-async` or `publish-async` usually
  means the node is busy. Wait for the `Retry-After` header. If the body names a
  job (`jobId` or `existingJobId`), follow that job instead of resending. Resend
  a publish only if the answer says `jobCreated: false`; otherwise
  [find the job](../build/async-jobs.md#retry-safely) first. Never resend under a new name. What each answer means:
  [Async Share and Publish Jobs](../build/async-jobs.md).
- A `503` with `retryable: true` and code `CONTEXT_GRAPH_READ_AUTHORITY_UNAVAILABLE`
  means the node could not read a Context Graph's authority in time, usually
  because an RPC endpoint is slow. It refuses rather than guesses, and nothing was
  read or changed. The `dkg` CLI asks again by itself for reads and subscribes (and
  for a synchronous publish on `CONTEXT_GRAPH_AUTHORITY_UNAVAILABLE`): up to four
  times, after 1, 2, 4 and 8 s, or the `Retry-After` when that is longer. A client
  of your own should do the same. If the answer stays, check the node's RPC
  endpoints. From 10.2.5, a shared-memory query of a graph that is public on-chain
  can also get it shortly after a start or a new subscription, while the node is
  still loading that graph. From 10.2.6 this includes a saved graph that still
  waits to be picked up after a start. A node picks up 64 graphs at a time.
  `maxRehydratedContextGraphSubscriptions` in its config sets another number,
  and `0` means no limit.
- To see whether admission, the store or the workers are slow, read the
  `async_admission_usage` line in `dkg logs`. The daemon writes it every five
  minutes. How to read it: [Monitor Store and Queue Pressure](backpressure-observability.md).
- To see whether a node that syncs after a restart is catching up or stuck, compare two
  `sync_progress` lines in `dkg logs`:
  [Sync progress line](backpressure-observability.md#sync-progress-line).
- If jobs got slower after an update, check the start-up line
  `Store control path: ...`. To turn the path off, see
  [Store control path](async-queue-operations.md#store-control-path).
- A `503` with code `RPC_ENDPOINT_MAJORITY_UNAVAILABLE` from the first publish into
  a new Context Graph means that too few RPC endpoints answered. Before the node
  registers a graph, it looks the name up on the chain, and more than half of the
  configured endpoints have to answer that lookup. Try again. If the error stays,
  the node's log names the endpoints that gave no answer (`No answer from [...]`):
  replace them or take them out of `chain.rpcUrls`, then restart the node.

## Slow or stalled node: record a CPU profile

When the node answers slowly, or `dkg logs` shows `Event loop blocked`
warnings, record a CPU profile while the problem is happening:

```bash
dkg debug cpu-profile --seconds 30
```

- It needs the node-level admin token, which the CLI reads from the node's
  home directory. Agent-scoped tokens get `403`.
- The node records its main thread for 10 s by default and 60 s at most; a
  longer request is shortened to 60 s. One profile runs at a time: a second
  request gets `409`.
- The node writes `cpu-<start time>.cpuprofile` into the `diagnostics` folder
  of its home directory (`~/.dkg`, or `DKG_HOME`), and the command prints the
  path. The node does not delete old profiles.
- Open the file in Chrome DevTools (Performance panel, Load profile) or any
  other `.cpuprofile` viewer.
- The node profiles itself in process: no debugging port is opened, and the
  profiler is closed when the recording ends or fails. CPU use is slightly
  higher while it records. If the node starts to shut down, the profile ends
  early and is still written.
- Over HTTP: `POST /api/diagnostics/cpu-profile` with `{"seconds": 30}`. The
  request stays open until the file is written.

## Agent integrations

- MCP: restart the client after setup and inspect the tool list.
- Hermes: confirm the gateway is running and `API_SERVER_ENABLED=true`.
- OpenClaw: restart the gateway after setup if the adapter does not appear.

## Get help

- **Questions:** ask in the [OriginTrail Discord](https://discord.com/invite/xCaY7hvNwD) or the [Telegram group](https://t.me/origintrail).
- **Bugs and feature requests:** [open a GitHub issue](https://github.com/OriginTrail/dkg/issues). Include your DKG version (`dkg --version`), the network and the relevant log lines.
- **Security vulnerabilities:** [report them privately on GitHub](https://github.com/OriginTrail/dkg/security/advisories/new), never in a public issue or chat.

Never share your seed phrase, private keys or node auth token with anyone, including people who offer support.
