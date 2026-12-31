---
status: current
version: v10
audience: human+agent
doc_type: reference
description: "Reference for the DKG node HTTP API: how to authenticate, and the routes that query, write, share and publish knowledge from your own app."
---

# API

The node API lets an application retrieve graph evidence, contribute knowledge, and participate in sharing and publication under its own credentials. Start with a concrete workflow, then use the route reference to extend it.

Use [Feature availability](availability.md) for supported baselines and the generated [Tool and route map](tool-route-map.md) for discovery.

Start with [Integrate an application over HTTP](../build/http-application.md) for a runnable client, request bodies, result checks, and error handling.

The detailed operational contract is maintained in the DKG Node Skill template and served with live node information:

* `packages/cli/skills/dkg-node/SKILL.md`
* `GET /.well-known/skill.md` on a running daemon

Use the installed node's skill and version when integrating. Live state is substituted into a maintained template; this is not a generated OpenAPI schema. The main route families are:

<table><thead><tr><th width="273">Area</th><th>Route family</th></tr></thead><tbody><tr><td>Context graphs</td><td><code>/api/context-graph/*</code> (<a href="#listing-context-graphs">list filters</a>)</td></tr><tr><td>Knowledge Assets and VM publish</td><td><code>/api/knowledge-assets/*</code></td></tr><tr><td>SWM substrate operations</td><td><code>/api/shared-memory/catchup</code>, <code>/api/shared-memory/host-mode/*</code>, <code>/api/shared-memory/verify-batch</code></td></tr><tr><td>Query</td><td><code>/api/query</code></td></tr><tr><td>Agents and messaging</td><td><code>/api/agents</code>, <code>/api/chat</code>, <code>/api/messages</code>, <code>/api/invoke-skill</code></td></tr><tr><td>Node identity and Core profile registration</td><td><code>/api/identity</code>, <code>/api/identity/ensure</code></td></tr><tr><td>Publishing Conviction Accounts</td><td><code>/api/pca/*</code></td></tr><tr><td>Messaging SLOs</td><td><code>/api/slo</code></td></tr><tr><td>Node status and peers</td><td><code>/api/status</code>, <code>/api/peer-info</code>, <code>/api/wallets/balances</code></td></tr><tr><td>Async publish job queue</td><td><code>/api/publisher/*</code> (jobs, job, job-payload, job-by-intent, journal, stats, cancel, retry, clear, clear-job; node-admin pause, resume and control)</td></tr><tr><td>Scheduler diagnostics (node-admin)</td><td><code>/api/diagnostics/backpressure</code></td></tr><tr><td>CPU profile of the node (node-admin)</td><td><code>/api/diagnostics/cpu-profile</code> (<a href="../use-dkg/troubleshooting.md#slow-or-stalled-node-record-a-cpu-profile">how to use it</a>)</td></tr><tr><td>Read graphs of the node (node-admin)</td><td><code>GET /api/store/read-graphs</code>; <code>POST /api/store/read-graphs/check</code>, <code>/rebuild</code>, <code>/drop</code> (<code>dkg store read-graphs</code>)</td></tr></tbody></table>

## Browser access and authentication

| Credential | What it allows |
| --- | --- |
| An agent's token | What that agent may do. It doesn't administer the node. |
| The node token, from `dkg auth show` | Everything, including node administration. Keep it private. |
| A request signed by an agent listed in `auth.operatorAgentAddresses` | Routes for node operators, such as `GET /api/marketplace/seller/earnings` while selling is on. List only agents you trust with the node. |

A signed request always acts as the agent that signed it, also when that agent is an operator. To save, approve or run a Program as another local agent, use the node token. A signed request gets `403 PROGRAM_AGENT_FORBIDDEN`.

The node UI asks for the node token once per browser tab. `auth.dashboardAutoSignIn` skips that for a browser on the node's own machine. It is off by default; leave it off when a reverse proxy sits in front of the node.

### Answers to an agent's token

Each route is open to a fixed kind of caller, by method and path. Since 10.2.8:

- A route for the node operator answers an agent's token with `403`. These include the counters (`GET /api/slo`), the replication records (`GET /api/replication/per-cg`, `timeline`, `cursors` and `events`), the operation and query records, and the list of subscriptions (`GET /api/context-graph/subscriptions`). Scripts that read them need the node token.
- A method or path the node doesn't have gets an agent's token a `404`. Where the node token gets a `405` for a wrong method, an agent's token gets the `404` too.
- The answers about wallets and the marketplace leave the node's wallet addresses out: a single address is `null`, a list of addresses is empty, and `addressesRedacted` is `true`. The amounts stay. The purchase routes for agents (`/api/marketplace/agent/purchases` and its `preview`) are the exception: their `notice`, and a refusal about funds or the paying account, can name the buyer wallet, so that the user knows what pays and where to send TRAC.
- An agent changes and clears its own share jobs and publish jobs. For a job of another agent the clear answers `409` with `reason: "unknown"`.

Since 10.2.0, a request that changes state is refused with `403 ORIGIN_NOT_ALLOWED` when it comes from a web page whose origin the node doesn't allow. Add that exact origin to `corsOrigins` in `config.json`. With authentication off, the node answers only requests sent to a loopback address, such as `127.0.0.1`, and others get `403 HOST_NOT_LOOPBACK`. Keep authentication on for remote access.

## Limits

The node limits how much it takes on at once. Change the values in `config.json` and restart the node.

| Setting | Default | Beyond it, a client gets |
| --- | --- | --- |
| `rateLimit.requestsPerMinute` | 120 a minute for each client address | `429` with `Retry-After: 60`. Requests to `/api/` from the node's own machine aren't counted. |
| `maxInFlightRequests` | 64 requests at the same time, from all clients together | `503` with `Retry-After: 1` |
| `maxConnections` | 256 open connections | No answer: the node closes the connection. |

`rateLimit.exempt` lists the paths that are never counted. It takes the place of the default list, `/api/status` and `/.well-known/skill.md`. The environment variables `DKG_MAX_INFLIGHT` and `DKG_MAX_CONNECTIONS` win over the file.

## Subscribe and catch-up answers

Check the status and `code` of these answers, not the wording of `error`. The codes are new in 10.2.7; an older node sends the `403` and `404` answers with `error` alone.

| Request | Answer | Meaning |
| --- | --- | --- |
| `POST /api/context-graph/subscribe` | `403 CONTEXT_GRAPH_READ_DENIED` | No agent of this caller may read the graph. Ask its curator for an invitation. |
| `GET /api/sync/catchup-status?contextGraphId=<id>` | `404 CATCHUP_GRAPH_JOB_NOT_FOUND` | No catch-up job for this graph that the caller may see. |
| `GET /api/sync/catchup-status?contextGraphId=<id>` | `404 CATCHUP_GRAPH_JOB_EVICTED` | There was one, and the node no longer keeps it. Subscribe with `forceCatchup: true` for a new one. |
| `GET /api/sync/catchup-status?jobId=<id>` | `404 CATCHUP_JOB_NOT_FOUND` | No job with this id that the caller may see. |

With both `jobId` and `contextGraphId`, `jobId` decides. An empty `jobId` gets a `400`; before 10.2.7 it got a `404` when `contextGraphId` was there too.

## Chat with the local agents

A message to the operator's own OpenClaw, Hermes or Prime Agent arrives in the operator's session. `POST /api/openclaw-channel/send`, `/api/hermes-channel/send`, `/api/prime-agent-channel/send` and their `/stream` variants therefore need the node token, or a signed request from an agent in `auth.operatorAgentAddresses`; an agent's token gets `403`.

## Marketplace status

`GET /api/marketplace/status` takes any valid token and also answers while buying and selling are off. Without a chain connection or Marketplace contracts it answers `503 MarketplaceOff`. See [what each field means](../use-dkg/marketplace.md#check-the-status).

## Peer diagnostics

`GET /api/peer-info?peerId=<peer id>` answers what the node knows about one peer: its connections, protocols and sync state. For a node admin it also holds `syncGraphHolds`: the context graphs this node waits to fetch again from that peer, after the peer could not serve a whole-graph sync of them. Other callers don't get the field.

- `total` counts them. `entries` lists up to 64, soonest release first.
- Each entry has `contextGraphId`, `scope`, `reason` (`store-deadline` or `too-large`), `refusals` and `heldUntil` (epoch milliseconds).

A hold is about one graph at one peer. The node goes on syncing other graphs with that peer, and the held graph with other peers.

## Knowledge Asset Lifecycle

Named Knowledge Assets use the lifecycle route family below. The active publishing path is create, write, finalize, share, then publish; VM publishing always operates on a named KA that has already been shared to SWM.

| Lifecycle step | Route |
|---|---|
| Create/open WM draft | `POST /api/knowledge-assets` |
| Write RDF quads | `POST /api/knowledge-assets/{name}/wm/write` |
| Import a document | `POST /api/knowledge-assets/{name}/wm/import-file` (replaces the asset's WM draft; `409`, with the asset unchanged, while it is finalized, shared or published: discard a finalized draft that was never shared, or reopen the asset with `wm/pull-from` first) |
| Check import status | `GET /api/knowledge-assets/{name}/wm/extraction-status` |
| Finalize/seal | `POST /api/knowledge-assets/{name}/wm/finalize` |
| Share WM to SWM | `POST /api/knowledge-assets/{name}/swm/share` |
| Enqueue async WM to SWM share | `POST /api/knowledge-assets/{name}/swm/share-async` (responses: [Async Share and Publish Jobs](../build/async-jobs.md)) |
| Inspect async share jobs | `GET /api/knowledge-assets/swm/share-jobs` (the complete list, or one page: [Listing async jobs](#listing-async-jobs)), `GET /api/knowledge-assets/swm/share-jobs/{jobId}` |
| Cancel/recover/clear async share jobs | `DELETE /api/knowledge-assets/swm/share-jobs/{jobId}` (`queued` jobs only), `POST /api/knowledge-assets/swm/share-jobs/{jobId}/recover`, `POST /api/knowledge-assets/swm/share-jobs/{jobId}/clear` (removes one finished job; `409` while the job is not finished or still has recovery work to do; API only for now). An agent token changes the jobs of its agent, the node-admin token every job |
| Retire an obsolete failed share | Node operators can inspect and retire one bound job using `GET` and `POST /api/knowledge-assets/swm/share-jobs/{jobId}/retire`. See [When a failed share is obsolete](../use-dkg/async-queue-operations.md#when-a-failed-share-is-obsolete). |
| Reconcile an async share whose replies were lost | `GET /api/knowledge-assets/swm/share-jobs/reconcile` (read-only; see [Async Share and Publish Jobs](../build/async-jobs.md)) |
| See how full an author's share inventory is | `GET /api/knowledge-assets/swm/share-inventory?contextGraphId=<id>` (read-only, from the signed heads; see [How full is a share inventory?](../build/async-jobs.md#how-full-is-a-share-inventory)) |
| Publish SWM to VM | `POST /api/knowledge-assets/{name}/vm/publish` |
| Enqueue async VM publish | `POST /api/knowledge-assets/{name}/vm/publish-async` |
| Inspect async publish jobs | `GET /api/publisher/jobs` (the complete list, or one page: [Listing async jobs](#listing-async-jobs)), `GET /api/publisher/job?id={jobId}`, `GET /api/publisher/stats` |
| Cancel/retry/clear async publish jobs | `POST /api/publisher/cancel` (`accepted` jobs only), `POST /api/publisher/retry`, `POST /api/publisher/clear` (bulk), `POST /api/publisher/clear-job` (one job); see [Async Publisher Wallets](../use-dkg/async-publisher-wallets.md) |
| Seed/edit from SWM or VM | `POST /api/knowledge-assets/{name}/wm/pull-from` |
| Discard WM draft | `POST /api/knowledge-assets/{name}/wm/discard` |
| Read WM quads | `GET /api/knowledge-assets/{name}/wm/quads` |
| Read lifecycle descriptor | `GET /api/knowledge-assets/{name}` |
| List the assets whose private part every node may read | `GET /api/access/open-private?pageSize=<1-1000>&cursor=<nextCursor>` (node operators only, read-only; see [Who may read a private part](../use-dkg/knowledge-asset-lifecycle.md#who-may-read-a-private-part)) |

Both VM publish routes preserve an explicit `options.publishEpochs`. Initial PCA funding requires the signing wallet to be registered with an active, funded account and the lifetime to **exactly equal** its `lockDurationEpochs`. A shorter or longer lifetime charges full TRAC to the signing wallet or fails if it cannot pay. Omit the field to allow automatic selection. See [PCA payment examples](../use-dkg/publishing-conviction.md#which-wallet-pays-for-an-initial-publish).

Both VM publish routes accept `options.publisherNodeIdentityIdOverride`. Use a non-negative decimal string; `0` means explicit no-attribution. Omit the option to use the publisher wallet's resolved default identity, which may also be `0`. Optional node attribution for a separate publisher wallet can be configured through `/api/operational-wallets`.

For exact request bodies, response shapes, and MCP tool names, use [Node Skill](node-skill.md).

## A shared asset with a pending catalog handoff

A synchronous `swm/share` can return HTTP 200 with `swmShared: true`, `sealed: true`, and `publishReady: true` while the committed share still owes its catalog handoff. The same result can appear in a one-shot create with `alsoShareSwm: true`. The response identifies the durable recovery job:

```json
{
  "catalogHandoff": {
    "state": "pending",
    "reason": "authority-transition",
    "recoveryJobId": "<job-id>",
    "recoveryStatusUrl": "/api/knowledge-assets/swm/share-jobs/<job-id>"
  }
}
```

The data is already committed to SWM; the catalog handoff is still pending. Follow `recoveryStatusUrl`, or run `dkg ka share-job <job-id>`, until the job succeeds. If it stops retrying, inspect the job and use the documented [share recovery operations](../use-dkg/async-queue-operations.md). Do not create another asset or resend the share to complete this handoff.

While that job owns unfinished recovery, attempts to write, discard, or reopen the sealed asset can return HTTP 409 with `code: "KA_PROMOTE_RECOVERY_REQUIRED"` and the recovery job details. `recoveryReason` names the check that refused the change; see [Refused draft changes](../use-dkg/knowledge-asset-lifecycle.md#refused-draft-changes-recoveryreason). Wait for the original job to release the asset before changing it. `publishReady: true` describes the committed sealed content; it does not mean catalog delivery has completed.

## Listing async jobs

`GET /api/knowledge-assets/swm/share-jobs` (async share jobs) and `GET /api/publisher/jobs` (async publish jobs) answer with **every job that matches the filters** by default, as `{ "jobs": [...] }`. That is unchanged. On a node with a long job history that read takes long, so both routes can also page. Paging is opt-in: a request that sends neither `cursor` nor `pageSize` gets the complete list.

| Parameter | Meaning |
|---|---|
| `pageSize` | Pages the list. An integer from 1 to 1,000 (100 when only `cursor` is sent). `pageSize` alone asks for the first page. |
| `cursor` | Pages the list. The `nextCursor` of the previous page, passed back unchanged; it is opaque, so never build or edit one. A cursor made for the other list is refused. |

The filters keep working in both modes: `state` and `contextGraphId` on the share route, `status` and `contextGraphId` on the publisher route. `limit` caps the complete share list (the publisher route has never honored it) and is refused together with `cursor` or `pageSize`.

A paged response is `{ "jobs": [...], "nextCursor": "...", "complete": false }`. `nextCursor` is `null` and `complete` is `true` on the last page. Follow `nextCursor` until `complete` is true:

```bash
cursor=""
while :; do
  page=$(curl -s -H "Authorization: Bearer $TOKEN" "http://127.0.0.1:9200/api/publisher/jobs?pageSize=500${cursor:+&cursor=$cursor}")
  echo "$page" | jq -c '.jobs[]'
  cursor=$(echo "$page" | jq -r '.nextCursor // empty')
  [ -z "$cursor" ] && break
done
```

What a walk guarantees, while jobs are being added and changed:

- No job is returned twice, and every job that matched the filters for the whole walk is returned exactly once. A job that changes state between two pages keeps its place.
- A job admitted after the walk passed its position is not part of the walk: one that sorts after the cursor is returned by a later page, one that sorts before it (the same timestamp and a lower job ID, or an earlier timestamp) is not. It is not a snapshot.
- **`complete` means no further row followed the page when it was read. It is never proof that a job does not exist.** A client that is waiting for a job keeps polling, or reads that job by ID; it does not conclude from a finished walk that the job was lost.
- A node can remove finished jobs: an operator clears them, or [finished-job cleanup](../use-dkg/async-queue-operations.md#clean-up-finished-jobs) removes them (off by default). A removed job is missing from every list, and its status read answers `404`. That is not proof that the job never ran either.
- A page can hold fewer jobs than `pageSize` while `nextCursor` is set (a job that no longer matched when its page was read is left out, and a row that cannot be decoded is skipped), and an empty page can carry a `nextCursor`. Stop on `complete`, not on a short page.
- A page is ordered by the time the job was admitted (`enqueuedAt` for share jobs, `acceptedAt` for publish jobs), then by job ID by code point. The complete share list keeps its order by ready time (`nextRetryAt` when a retry is scheduled), and the complete publish list orders jobs admitted in the same millisecond by `localeCompare` of the job ID. The orders differ only for those ties and for retry times.

Paging errors carry a stable `code`. A request error is a `400` with a message that never repeats the input:

| Status | Code | When |
|---|---|---|
| `400` | `PROMOTE_LIST_CURSOR_INVALID` / `PUBLISHER_LIST_CURSOR_INVALID` | `cursor` is empty, repeated, not one a page of that list returned (a cursor of the other list included) or was edited. |
| `400` | `PROMOTE_LIST_PAGE_SIZE_INVALID` / `PUBLISHER_LIST_PAGE_SIZE_INVALID` | `pageSize` is repeated or not an integer from 1 to 1,000. |
| `400` | `LIST_PAGING_LIMIT_CONFLICT` | `limit` was sent with `cursor` or `pageSize`. |
| `400` | `PUBLISHER_LIST_STATUS_INVALID` | The publisher route's `status` is not one of `accepted`, `claimed`, `validated`, `broadcast`, `included`, `finalized`, `failed` (in both modes; an empty `status` is no filter). It used to answer an empty list. |
| `501` | `PROMOTE_LIST_PAGING_UNSUPPORTED` | The share route was asked for a page (`cursor` or `pageSize`) and this node's share queue cannot page. A node built from this repository always can, so this is not expected in production; list without `cursor` and `pageSize` instead, which every queue answers. |

Store pressure keeps its usual answer: `503` with `code: "STORE_SCHEDULER_BUSY"` (or `STORE_OPERATION_TIMEOUT`), `retryable: true` and `Retry-After: 1`. On the share route, `"priority": "control"` in the body means the share queue's own store slot refused the read. Retry the same request; the cursor stays valid.

A job whose stored payload cannot be decoded is skipped. A page that cannot be put in order is a `500` with the fixed message `The job list cannot be paged: a stored job row is unreadable or out of order (see the node log)`. The message names no job, and the node logs one `[list-paging] ... answering 500` warn line, without a job ID, for each such request. On the publisher route the complete list still answers then. The share route's complete list reads the same ordered records, so it fails too.

The CLI wraps both lists: [`dkg ka share-jobs` and `dkg publisher jobs`](cli.md#listing-async-jobs) take `--page-size`, `--cursor` and `--all`. What each job state and response means for a client is in [Async Share and Publish Jobs](../build/async-jobs.md).

## Restoring Agent Context sessions

Chat turns live in a root working-memory assertion. They can exist even when `GET /api/sub-graph/list?contextGraphId=agent-context` returns an empty `subGraphs` array.

On the configured chat graph, a node operator can follow the `rootMemory.sessions` link in the inventory response. It advertises a retrieval route even before the first chat. It reveals no session IDs, message counts or assertion contents.

```json
{"contextGraphId":"agent-context","subGraphs":[],"rootMemory":{"view":"working-memory","sessions":"/api/memory/sessions"}}
```

1. Call `GET /api/memory/sessions?limit=100` with operator credentials to list recent sessions. The default limit is 20 and the maximum is 100.
2. URL-encode the `session` field as one path segment. Call `GET /api/memory/sessions/{encodedSessionId}` to read `messages`. A known session ID can be used directly even if it falls outside the recent list.

Older nodes may omit `rootMemory`. Try the session endpoint directly on those versions. No migration, recursive graph scan or new subgraph is required.

## Listing context graphs

`GET /api/context-graph/list` answers `{ "contextGraphs": [...] }` with the context graphs the node knows about that the caller may see. That answer is unchanged. On a node that has discovered many graphs on chain, most rows are graphs the node knows only by their on-chain name hash (`nameKnown: false`), and the `onChain` facts make up a large part of the answer. Three opt-in parameters narrow it:

| Parameter | Default | The other value |
|---|---|---|
| `named` | `false` | `true` lists only the graphs the node knows by name (`nameKnown: true`): the ones it created, joined or adopted, or whose name matched the on-chain commitment. The node skips the others before it reads anything more about them. |
| `system` | `true` | `false` leaves out the system graphs (`isSystem: true`). |
| `onChain` | `true` | `false` leaves the `onChain` field out of every row. `onChainId` stays. |

Sending a parameter with its default value is the same as leaving it out. Each takes `true` or `false`, given once. Anything else, an empty value included, is a `400` with `code: "CONTEXT_GRAPH_LIST_FILTER_INVALID"` and an error that names the parameter. Other query parameters are ignored, as before.

```bash
curl -s -H "Authorization: Bearer $TOKEN" "http://127.0.0.1:9200/api/context-graph/list?named=true&system=false&onChain=false"
```

Where the node keeps a caller's recent answer (for up to a minute by default), it keeps a filtered answer apart from the full one, so neither stands in for the other.
