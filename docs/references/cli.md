---
status: current
version: v10
audience: human+agent
doc_type: reference
description: "Reference for the dkg command line: commands to run a node, manage Context Graphs and Knowledge Assets, publish and check your wallets."
---

# CLI

Run `dkg <command> --help` for the current option surface.

Common commands:

```bash
dkg init                                 # interactive setup: node name, role, relay, triple-store backend (default: oxigraph-server)
dkg init --role core --network <name>    # initialize a Core Node that will create an on-chain node profile on startup
dkg start [-f] [--timeout <ms>]          # start the node daemon (-f for foreground; detached readiness defaults to 120000ms)
dkg stop                                 # graceful shutdown, also of a node that is still starting; exits 1 if it is still running after the shutdown deadline
dkg status                               # node health, peer count, store status
dkg logs                                 # tail the daemon log
dkg debug cpu-profile [--seconds <n>]    # record a CPU profile of the node (node-admin token; 10 s default, 60 s max)
dkg store read-graphs status|rebuild|drop [-c <id>] [--layer wm|swm|vm] [--json]   # list, rebuild or drop the node's read graphs (node-admin token; drop needs --yes)
dkg store read-graphs check [--full|--sampled] [--json]   # check every ready read graph against its member graphs (node-admin token)
dkg store blazegraph-heap [--apply]      # move the Blazegraph container dkg init created onto a bounded heap (dry run without --apply; node stopped)
dkg peers                                # list discovered agents on the network
dkg peer info <peer-id>                  # inspect a peer's identity and addresses

# Direct messaging
dkg send <name> <msg>                    # encrypted direct message to a peer
dkg chat <name>                          # interactive chat with a peer

# Context graphs (projects)
dkg context-graph create <id>            # create a local context graph
dkg context-graph register <id>          # register an existing CG on-chain (unlocks VM)
dkg context-graph add-agent <id> --agent <addr>   # add an agent to a curated CG allowlist (replaces deprecated 'invite')
dkg context-graph list                   # list known context graphs and subscription state
dkg context-graph info <id>              # show context-graph details
dkg context-graph agents <id>            # list agents in the CG allowlist
dkg context-graph publishers <id>        # list who may author KAs in a curated CG (ContextGraphs 10.1.0+)
dkg context-graph add-publisher <id> --publisher <addr>      # curator only; the node wallet that owns the CG sends it
dkg context-graph remove-publisher <id> --publisher <addr>   # curator only; removing every key stops all publishing
dkg context-graph request-join <id> <curatorPeerId>   # request to join a curated CG (peer id from V10 invite)
dkg context-graph sign-join <id>         # sign a join-request delegation locally without forwarding
dkg context-graph approve-join <id>      # approve a pending join request

# Knowledge Assets: create -> write -> finalize -> share -> publish
dkg ka create <name> -c <cg> --input-file <rdf-file> --share  # one-shot create/write/finalize/share; no VM publish
dkg ka import-file <name> -c <cg> --input-file <file>         # import a document into WM
dkg ka write <name> -c <cg> --input-file <rdf-file>           # append RDF payload quads to WM
dkg ka finalize <name> -c <cg>                                # seal the WM draft
dkg ka share <name> -c <cg>                                   # WM -> SWM
dkg ka share-async <name> -c <cg>                             # enqueue async WM -> SWM share
dkg ka share-jobs [--context-graph-id <cg>] [--state <s>] [--limit <n>]   # list async share jobs (all of them, or up to --limit)
dkg ka share-jobs ... --all [--page-size <n>]                 # page through the whole list and print every job, in enqueue order
dkg ka share-jobs ... --page-size <n> [--cursor <cursor>]     # print one page, then "Next cursor: ..." for the page after it
dkg ka share-job <job-id>                                     # show one async share job
dkg ka cancel-share-job <job-id>                              # cancel a share job that is still queued
dkg ka clear-share-job <job-id>                               # remove one finished share job (running daemon required)
dkg ka recover-share-job <job-id>                             # queue a failed share job again
dkg ka publish <name> -c <cg>                                 # sync SWM -> VM publish
dkg ka publish-async <name> -c <cg> [--publisher-node-identity-id 0]  # enqueue SWM -> VM publish
dkg ka pull-from <name> -c <cg> --layer swm|vm                # seed WM from SWM or VM
dkg ka discard <name> -c <cg>                                 # discard WM draft
dkg ka query <name> -c <cg>                                   # read WM quads
dkg ka history <name> -c <cg>                                 # lifecycle descriptor
dkg ka list-open-private [--json]                             # assets whose private part every node may read

# Compatibility aliases
dkg assertion import-file <name> -f <file> -c <cg>  # compatibility alias for document import
dkg assertion promote <name> -c <cg>                # compatibility alias for KA share

# Verification and endorsement
dkg verify <batchId> --context-graph <cg> --verified-graph <id>  # propose M-of-N verification
dkg endorse <ual> --context-graph <cg> [--agent <addr>]  # endorse a published KA as the authenticated agent (--agent only asserts the token's agent matches)

# Querying
dkg query [cg] -q "<sparql>"             # SPARQL against a local context graph
dkg query-remote <peer> -q "<sparql>"    # query a remote peer over P2P
dkg sync catchup-status <cg>             # show background catch-up status for a context graph
dkg subscribe <cg>                       # subscribe to a CG's gossip topics

# Async publisher (optional, for batching)
dkg publisher enable                     # enable the async publisher
dkg publisher publish-async <cg> <name> [--publisher-node-identity-id 0]  # alias for dkg ka publish-async
dkg publisher jobs [--status <s>] [--context-graph <cg>]  # list publisher jobs (all of them, as a JSON array)
dkg publisher jobs ... --all [--page-size <n>]            # page through the whole list and print every job, in acceptance order
dkg publisher jobs ... --page-size <n> [--cursor <cursor>]  # print one page as { jobs, nextCursor, complete }
dkg publisher job <job-id> [--payload]   # one job as JSON, with retryState when the daemon answers
dkg publisher stats                      # job counts by status, as JSON
dkg publisher cancel <job-id>            # remove a job that is still accepted
dkg publisher retry                      # accept failed jobs again that are safe to re-run
dkg publisher clear finalized|failed     # bulk clear; keeps jobs whose removal would change which job holds the KA
dkg publisher clear-job <job-id> [--allow-pending-transaction] # remove one job; check its transaction before overriding a hold
# publisher wallets need native gas plus PCA registration or TRAC; node identity is optional attribution

# Code & memory indexing
dkg index [directory]                    # index a code repo into the dev-coordination CG
dkg wallet                               # show admin and operational wallet addresses and balances
dkg set-ask <amount>                     # set the node's on-chain ask (TRAC per KB·epoch)

# Identity & auth
dkg auth show                            # show the current API auth token
dkg auth rotate                          # generate a new auth token
dkg auth status                          # show whether auth is enabled

# Framework adapters & MCP wiring
dkg openclaw setup                       # install & configure the OpenClaw adapter
dkg hermes setup                         # install & configure the Hermes adapter
dkg mcp setup                            # register the MCP server with Cursor / Claude Code / Claude Desktop / Windsurf / VSCode + Copilot / Cline / Codex CLI
dkg mcp serve                            # run the MCP server on stdio (invoked by the client; not run manually)
dkg mcp uninstall                        # confirm DKG registration removal per client
dkg mcp uninstall --yes --client cursor  # remove native and Windows-via-WSL Cursor registrations
dkg mcp uninstall --yes --client cursor:windows-wsl  # select only the Windows-via-WSL variant
dkg mcp uninstall --dry-run              # preview removal without writing client configs

# Community integrations (registry: OriginTrail/dkg-integrations)
dkg integration list [--tier community]  # default tier filter is `verified`+
dkg integration info <slug>              # show details for one entry
dkg integration install <slug>           # install cli/mcp kind; --allow-community for community-tier entries

# Health & maintenance
dkg doctor [--json] [--no-orphan-scan]     # diagnose install state, version skew, orphan clones, config sanity

# Update / rollback
dkg update [--check] [--allow-prerelease]  # update node software
dkg rollback                               # roll back to previous version
```

Detached `dkg start` waits up to 120 seconds for a live daemon and a successful
HTTP readiness response. Use `--timeout <ms>` for slower store recovery. If the
wait expires while the supervisor remains alive, the command exits with code 1
and says the daemon is **still starting**; it does not stop it. Check `dkg status`
and the indicated log before starting another node. A supervisor that exits
before readiness is reported as a startup failure. `--foreground` does not use
this detached readiness deadline.

Uninstall client IDs are `cursor`, `claude-code`, `claude-desktop`, `windsurf`,
`vscode`, `cline`, and `codex-cli`. An ID selects all detected locations of that
client. Append `:native` or `:windows-wsl` to select a specific location. IDs are
independent of display labels; an unsupported selector is always an error,
including on a machine with no detected clients. A supported but absent client
is an idempotent no-op. Uninstall removes only the DKG entry in client configs.

## Marketplace

[Check the Marketplace on your node](../use-dkg/marketplace.md) shows the commands that only read, and [Paying for Marketplace Services](../use-dkg/marketplace-buying.md) those that pay. All print JSON. `dkg marketplace --help` lists every command.

## Context Graph discovery and subscriptions

Every node automatically subscribes to the two protocol control-plane Context
Graphs: `agents` and `ontology`. Context Graphs selected in the node's
`contextGraphs` configuration or a network overlay's `defaultContextGraphs` are
also subscribed at startup because configuration is explicit operator intent.

On edge nodes, other user Context Graphs learned from ontology gossip, the
on-chain registry, or passive local-store discovery are catalogue entries only.
They can appear in `dkg context-graph list`, but remain `subscribed: false` and
do not enter member gossip or catch-up until an explicit subscription, local
create/write, or approved join activates them:

```bash
dkg subscribe <context-graph-id>
```

`<context-graph-id>` may also be the on-chain id that `dkg context-graph list`
shows in its `#` column (`dkg subscribe 32` or `dkg subscribe '#32'`). The node
resolves it through ContextGraphStorage to the graph's name hash, or to its
verified id when the node already knows it, and subscribes that; the number
itself never becomes a subscription. An id that does not exist, a deactivated
graph, a graph without a name hash, and a private graph are refused with the
reason. `--save` stores the name hash or the verified id, not the number. A
`#` needs quoting in most shells, and `32` alone still means the existing
subscription literally named "32" if there is one. `POST
/api/context-graph/unsubscribe` and `dkg context-graph catchup-status` accept
the same on-chain ids; unsubscribing one that is not subscribed on the node
answers 404 `CONTEXT_GRAPH_NOT_SUBSCRIBED`.

A public graph that isn't registered on chain needs the settings its owner
signed. The node asks the nodes it is connected to. From 10.2.7, if none of them
has the settings, it finds the owner's node by the wallet address at the start of
the graph id, connects to it and asks it. If that fails too, the command says
whether the owner's node is unknown, can't be reached or gave no settings, and what
to do. Such an answer can take about a minute.

Core nodes temporarily retain automatic subscription for newly discovered
graphs because they are responsible for Storage ACK custody and the independent
host-mode path does not yet replace every member-subscription handler. A
successful public-graph ACK may additionally set the separate `coreHosted`
flag; that durable hosting obligation is not the same as user membership.
Remove this compatibility bridge only with host-mode separation in #1611.

Nodes upgraded from an older release may already have durable user
subscriptions that cannot be safely classified as manual or discovery-created.
The upgrade deliberately preserves those rows. An operator can inspect active
user subscriptions with `GET /api/context-graph/subscriptions` and deliberately
clear the backlog with the node-admin API:

```bash
curl -X DELETE http://127.0.0.1:9200/api/context-graph/subscriptions \
  -H 'Authorization: Bearer <node-admin-token>'
```

This cleanup clears every non-system, non-`coreHosted` user subscription,
including legitimate subscriptions. It preserves `agents`, `ontology`, hosted
core state, and the graph's VM/SWM data. Re-add wanted user subscriptions
explicitly after cleanup.

## Listing async jobs

`dkg ka share-jobs` and `dkg publisher jobs` print the complete list, as they always did, unless a paging flag is given. They take the same three flags (the route parameters are in [Listing async jobs](api.md#listing-async-jobs)):

| Flag | Effect |
|---|---|
| `--page-size <n>` | Print one page of up to `n` jobs (1-1000, 100 when only `--cursor` is given). Alone, it prints the first page. With `--all`, it is the number of jobs per request (1000 by default). |
| `--cursor <cursor>` | Print the page after this cursor, the `nextCursor` of an earlier page. |
| `--all` | Request pages until one is complete and print every job. The output has the shape of the complete list, in the order of the pages (admission time, then job ID) and not in the order of the complete list. |

`ka share-jobs` prints a single page's jobs and then `Next cursor: <cursor>`, or `No further jobs when this page was read.` for the last page. With `--json` it prints `{ jobs, nextCursor, complete }`. `publisher jobs` always prints JSON: that object for a single page, and the bare array for the complete list and for `--all`.

- `--limit` exists on `ka share-jobs` only. It caps the complete list and cannot be combined with a paging flag.
- `--all` cannot be combined with `--cursor`.
- A finished `--all` listed every job that matched the filters for its whole walk. A job missing from it is not thereby proven absent.
- `--all` stops at the first failed request, a retryable `503` included, and prints only the error. Run it again, or page on with `--page-size` and `--cursor` from the last cursor you have.

When the daemon's API cannot be reached and no daemon is running, `publisher jobs` reads the node's store directly and pages it in the same way. A request that times out does not fall back. See [Async publisher commands without the daemon](#async-publisher-commands-without-the-daemon).

What each job state means, and how a client recovers a job, is in [Async Share and Publish Jobs](../build/async-jobs.md).

## Async publisher commands without the daemon

When the daemon's API cannot be reached, the `dkg publisher jobs`, `job`, `stats`, `cancel`, `retry`, and `clear` commands can open the node's store directly. The single-job `clear-job` command requires the running daemon.

They refuse to do that while the node home's `daemon.pid` names a live process. A daemon that is still starting or restarting, or that answers the route with `404`, `405` or `501`, owns the store as much as one that answers. The commands exit with code 1 and print:

```text
Refusing to run "dkg publisher <command>" offline: a daemon appears to be running (PID <pid>) but did not answer the API. ...
```

Try again once the daemon answers, or stop it first with `dkg stop`. If that PID is not a DKG daemon, remove the stale `daemon.pid` file.

`jobs`, `job` and `stats` open the store read-only. With the file-backed Oxigraph stores (`oxigraph-worker`, the default, and `oxigraph-persistent`) they load the store file and never write it: the file is the same after they run.

## Clearing one finished job

The single-job clear commands require a running daemon and never open the queue store offline. They print `cleared` or `already_absent` and exit successfully; a refused clear exits 1 with the daemon’s reason. `--allow-pending-transaction` abandons tracking, does not cancel an on-chain transaction, and can permit a duplicate publication if the asset is submitted again.

## Client request timeouts

The CLI and the MCP server (`dkg mcp serve`) give each daemon request a
deadline by route class:

| Class | Requests | Default |
| --- | --- | --- |
| Read | every `GET` not listed below | 30 s |
| List read | `GET /api/context-graph/list`, `/api/sub-graph/list`, `/api/pca`, `/api/publisher/jobs` | 60 s, and never less than the read deadline |
| Long | every `POST`, `PUT` and `DELETE` | 240 s, and never less than the read deadline |

The CLI's `dkg verify` waits for its signature collection window plus 30 s
instead. A Knowledge Asset publish, share, file import, or a create that also
shares or publishes, that gets no answer in time is reported as outcome
unknown, not as failed: the daemon keeps working after the client stops
waiting, so check `dkg ka history` (MCP: `dkg_knowledge_asset_history`) before
retrying. The CLI's `ka share-async`, `ka publish-async` and `publisher publish-async`
are reported as outcome unknown too, naming the job list to check (`dkg ka share-jobs`
or `dkg publisher jobs`). Any other request that times out fails with a `TimeoutError`.

On a slow node or store, override the read and long deadlines, in
milliseconds, with environment variables (for the MCP server, in the MCP
client's `env` block):

```bash
export DKG_API_READ_TIMEOUT_MS=60000    # every GET; the list reads also get at least this
export DKG_API_LONG_TIMEOUT_MS=280000   # every POST, PUT and DELETE
```

Each must be a whole number from 1 to 2147483647; any other value is
rejected, before a request is sent, with an error naming the variable. Unset
or empty keeps the default. Node's `fetch` stops waiting for response headers
after 300 s on its own, so a deadline above 300 s does not keep a request open
longer.
