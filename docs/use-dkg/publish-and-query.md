---
status: current
version: v10
audience: human+agent
doc_type: how-to
description: "Take knowledge from a private draft to a shared or on-chain Knowledge Asset, then find it again with free-text search or a SPARQL query."
---

# Publish & Query

Publish a finding when other participants need a durable record they can cite and check. Query shared or published knowledge when an agent or application needs evidence for its next step. These operations connect the work of contributors and consumers across the DKG.

The default DKG V10 write lifecycle is:

```
Working Memory -> Shared Working Memory -> Verifiable Memory
```

Use Working Memory first when an agent is drafting or iterating. Share to Shared Working Memory when peers should see it. Publish to Verifiable Memory only when the knowledge needs durable on-chain finality, and the wallet has funds.

```mermaid
flowchart LR
  WM["Working Memory draft"] --> Finalize["Finalize / seal"]
  Finalize --> SWM["Share to Shared Working Memory"]
  SWM --> VM["Publish to Verifiable Memory"]
```

## Start with a known result

Complete the [Atlas quickstart](../getting-started/quickstart.md) or [HTTP application example](../build/http-application.md) first. Both include supplied data and an expected answer. For documents, inspect [extraction status](../build/import-documents.md) before sealing or sharing.

## Optional on-chain publication

Continue only after the selected named KA is sealed and its full share has succeeded. Use the exact Context Graph ID and KA name from that workflow. Confirm that the configured network, author, access policy, and funded payer match the intended publication. [Funding](funding.md) explains the wallets and [what publishing costs](funding.md#what-publishing-costs).

```bash
dkg status
dkg wallet
dkg ka history atlas -c "$CG"
# Run this funded step only when on-chain publication is intended:
dkg ka publish atlas -c "$CG"
```

The supported per-KA publish path can register the Context Graph on first publication; that registration also needs gas and a [100 TRAC deposit](funding.md#context-graph-registration-deposit). Explicit registration remains available with `dkg context-graph register`. It is not required for the private draft tutorial. Both ways look the name up on chain first. If the same owner registered the graph from another node, that registration is used and no second deposit is paid.

Inspect the returned UAL, transaction result, and lifecycle state. A partial result or a transaction awaiting local reconciliation is not a completed workflow. Retrieve the published content from the VM view and check it against the intended version before reporting success.

For batching, enable/configure the async publisher and its wallets before using `dkg ka publish-async`. Persist the returned job ID and follow [Async Publisher Wallets](async-publisher-wallets.md) through chain finality and local completion. An accepted job is not proof of publication; retrying under another name can duplicate it.

Use [the edit lifecycle](knowledge-asset-lifecycle.md#editing-a-published-knowledge-asset) for updates. A stable UAL identifies the asset across revisions; record the version/commitment when an audit needs the exact historical content.

## Use the lifecycle through agent tools

Agents should follow the Node Skill lifecycle (create → write → finalize → share → publish):

* `dkg_knowledge_asset_create`
* `dkg_knowledge_asset_write`
* `dkg_knowledge_asset_finalize`
* `dkg_knowledge_asset_query`
* `dkg_knowledge_asset_share` (formerly `dkg_assertion_promote`)
* `dkg_knowledge_asset_publish`

Do not publish to Verifiable Memory just because data exists. Publishing spends gas/TRAC and should be an explicit finality choice.

## How long shared memory is kept

By default, a share can be removed from a node's shared memory 30 days after it was shared. A clean-up runs every 15 minutes and takes at most 1,000 shares at a time, so when many are due together, the last of them stay for some runs longer. This does not touch Verifiable Memory: published assets stay there.

Each node applies its own limit to its own copy. Set it with `sharedMemoryTtlMs` (milliseconds) in `config.json`, or on a running node with the node token:

```bash
TOKEN=$(dkg auth show)
curl -X PUT -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"ttlDays": 90}' http://127.0.0.1:9200/api/settings/shared-memory-ttl
```

`0`, in either place, switches the clean-up off. A change through the API is saved, and the clean-up follows it without a restart. What the node sends to nodes that catch up from it follows the new limit after its next restart.

A publish with the option `clearAfter: true` also removes every other share of its graph from this node. While another publish of the graph is open, the shares stay, also after a queued publish, and the next publish with `clearAfter` clears them. Should a publish stay open for good, a newer published version of its asset ends the wait.

Some shares stay longer than the limit:

* A share stays while a publish needs it: while the node publishes the asset, while a queued publish of the share is unfinished, and until it is known what became of a transaction already sent.
* A Core Node keeps the copies it signed for publication and still needs. See [Retention of StorageACK copies](run-node.md#retention-of-storageack-copies).
* The clean-up leaves in place what a share made with DKG 10.0.6 or earlier put into the shared-memory graph of one asset. Nothing on the node tells whether that asset was published, so it may be the only copy.

Members receive shares through a signed list that the author keeps for each context graph. After the author's node has removed an expired share, it takes the share off this list with the author's next share, and the new share reaches the members. With the new list, members also drop their copy of the expired share. In a private graph registered on chain nothing leaves the list, and a member's own limit does not remove what came through the list alone. A share stays on the list while a publish of it is unfinished; if the author's node no longer has its content, new shares reach the members once that publish has ended.

A member's own limit also applies to a share that reached it through the list alone, for example while it was offline. The time counts from the arrival on that node. The share then stays out of its shared memory, even while the author's node keeps it longer and still lists it, and also if you raise the limit later. This applies to public context graphs, to at most 200 such shares per clean-up, and not to the lists of authors whose key is on the same node. An author who still holds the share brings it to everybody again by making it anew: pull it back into Working Memory (`pull-from`), finalize it and share it.

A list holds at most 1,024 shares of one author in one context graph. Shares with private content only are not listed and do not count; they do count in a private graph registered on chain once the author's inventory there is so large that it is stored in pages. When an author has more, the list keeps the shares it holds, and newer versions of them still reach the members. The other shares wait. When a listed share is published or expires, the share that has waited longest takes its place and reaches the members. So if you steadily share more than 1,024 assets a month without publishing them, members get each share late: at 5,000 a month, only for about its last six days. Publish such assets, or spread them over several context graphs. The author's node also writes and signs the list anew for each share, which takes longer the longer the list is, so a burst of hundreds of shares reaches the members over many minutes. New shares go first; newer versions of listed shares, and shares that leave the list, get a turn in between. In a private graph registered on chain nothing leaves the list, so share further assets into another graph there. The author's node reports a full list in its log as `catalog_full`, with the graph, the number of shares and the limit.

## Query Knowledge

A useful query connects records into evidence for a task: which products use a component, which findings cite a source, or what a collaborating agent has contributed. Query the selected graph and memory layer, and preserve the source and version details needed to explain the answer.

Use `memory_search` (`dkg_memory_search` on the MCP runtime) for free-text recall and `dkg_query` for precise SPARQL.

### Free-text Recall

Use memory search when the user asks what the node remembers about a topic:

```
memory_search({ query: "relay discovery", limit: 10 })
```

Search ranks higher-trust memory above lower-trust memory:

```
Verifiable Memory > Shared Working Memory > Working Memory
```

### Structured Query

Use SPARQL when you know the graph pattern:

```sparql
SELECT ?s ?p ?o
WHERE {
  GRAPH ?g { ?s ?p ?o }
}
LIMIT 25
```

When querying sub-graph-routed data, use named graph patterns with `GRAPH ?g { ... }`. Many empty-query bugs come from asking the default graph while the data lives in named graphs.

Name the Context Graph whenever you can: `dkg query <context graph id> -q "SELECT ..."`, or `contextGraphId` in `POST /api/query`. A query without one runs only if you may read every Context Graph the node knows of. Otherwise the result is empty and the answer says why: `denied` with the code `UNSCOPED_QUERY_DENIED`, which `dkg query` prints. While the node cannot check every Context Graph, it answers a retryable `503 CONTEXT_GRAPH_READ_AUTHORITY_UNAVAILABLE`; that can last when the chain has no final answer for one of them, and naming a Context Graph is the way out. A node whose store runs as a server of its own, such as Oxigraph server or Blazegraph, cannot run such a query and answers `400 UNSCOPED_QUERY_NEEDS_CONTEXT_GRAPH`.

### Reads immediately after restart

This applies from 10.1.4. Check your version with `dkg --version` before relying on it. While a locally created graph restores its shared-memory catalog authority, an authorized local agent's read can return `503 CONTEXT_GRAPH_READ_AUTHORITY_UNAVAILABLE` with `Retry-After: 3`. Retry the same read after that delay. The response does not mean the graph is empty, and does not require sharing or publishing the data again. Working-memory and verifiable-memory queries keep their existing behavior. From 10.2.5, every caller who may read gets this answer for a graph that is public on-chain, on any node, while the node loads it, shortly after a start or a new subscription, or cannot yet prove its metadata from the chain. After a new subscription, the answer ends before the shared data has arrived from other nodes, so the first `200` can come without rows: `dkg sync catchup-status <context graph id>` shows when the catch-up is done. From 10.2.6 this covers a saved graph that the start has not picked up yet, because it waits behind the activation limit or for its access to be read. The list of saved queries then shows those in the other memory layers, and the counts of a sub-graph leave shared memory out. For other graphs, access denials for other callers remain unchanged.
