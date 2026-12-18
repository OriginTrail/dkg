---
status: current
version: v10
audience: human+agent
doc_type: how-to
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

Continue only after the selected named KA is sealed and its full share has succeeded. Use the exact Context Graph ID and KA name from that workflow. Confirm that the configured network, author, access policy, and funded payer match the intended publication. [Funding](funding.md) explains the wallets.

```bash
dkg status
dkg wallet
dkg ka history atlas -c "$CG"
# Run this funded step only when on-chain publication is intended:
dkg ka publish atlas -c "$CG"
```

The supported per-KA publish path can register the Context Graph on first publication; that registration also has on-chain prerequisites/costs. Explicit registration remains available with `dkg context-graph register`. It is not required for the private draft tutorial.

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


### Reads immediately after restart

The restart-readiness fix is currently source-only; check the installed release before relying on this behavior. While a locally created graph restores its shared-memory catalog authority, an authorized local agent's read can return `503 CONTEXT_GRAPH_READ_AUTHORITY_UNAVAILABLE` with `Retry-After: 3`. Retry the same read after that delay. The response does not mean the graph is empty, and does not require sharing or publishing the data again. Working-memory and verifiable-memory queries keep their existing behavior. Access denials for other callers remain unchanged.

## Read your Working Memory through SPARQL

The daemon saves chat turns in the default agent’s Working Memory. The [operator example](./working-memory/read-operator-working-memory.sh) runs the [chat query](./working-memory/chat-working-memory.rq) with the local node operator token and omits `agentAddress` by default. Set `DKG_HOME` to the node directory and `DKG_OPERATOR_TOKEN` to its operator token. The CLI reads the bound port and configured host from that home. For a loopback connection you can set a numeric `DKG_API_PORT` instead of `home`. The script overrides any inherited `DKG_AUTH_TOKEN`. Run it from the repository root to read up to ten recent exchanges for the current default identity. The command uses `--assertion-name chat-turns` so a migration backup in another draft cannot duplicate a reply. A named read targets the graph root by default. Set `DKG_CHAT_SUBGRAPH=code` when running the script to pass `--sub-graph-name code` to `dkg query` and read the same name in the registered `code` subgraph. Unset `DKG_CHAT_SUBGRAPH` to return to the root. To search across the caller’s drafts, run `dkg query` directly without either filter.

```sh
DKG_HOME="$DKG_HOME" DKG_API_PORT=home DKG_OPERATOR_TOKEN="$DKG_OPERATOR_TOKEN" sh docs/use-dkg/working-memory/read-operator-working-memory.sh
```

The query pairs each reply with its question using `replyTo` within the same session. It uses the latest stored completion only when the turn has one session and one message pair. Pending or failed updates, ambiguous legacy turns, and exchanges without a turn ID retain the original reply. For an exchange without a turn subject, `turn` is unbound.

The chat writer keeps the identity selected when the daemon started. If you registered the first custodial agent while the daemon was running, even **new** chat turns can still belong to the node peer ID until restart. Set `DKG_CHAT_OWNER` to that peer ID from `/api/status` and run the same operator script. This passes `--assertion-owner` while keeping the exact `chat-turns` filter. If you changed the default wallet, use the previous wallet address instead. Unset `DKG_CHAT_OWNER` to read the current default. The same graph and caller permissions apply.

A named assertion reads one identity at a time. With a default agent token, the CLI requests the wallet for named reads. Existing named HTTP requests that omit `agentAddress` still select the legacy peer for that token. Send `"useCallerWallet": true` to `/api/query` to match the CLI. An explicit `agentAddress` takes precedence and is subject to the same access checks. On a node that acquired a default wallet after storing chat under its peer ID, query the older history separately. As the node operator, POST to `/api/query` with `contextGraphId` set to `agent-context`, `view` to `working-memory`, `assertionName` to `chat-turns`, `agentAddress` to the node's original peer ID and `sparql` to the [chat query](./working-memory/chat-working-memory.rq). Keep the name filter to exclude backup assertions.

For a registered agent, set `AGENT_TOKEN` to its bearer token. Set `CONTEXT_GRAPH` to a graph where that agent already has a draft. The [agent example](./working-memory/read-agent-working-memory.sh) accepts a SPARQL query and reads that agent's drafts from the repository root.

```sh
CONTEXT_GRAPH="$CONTEXT_GRAPH" SPARQL='SELECT ?s ?p ?o WHERE { ?s ?p ?o } LIMIT 10' AGENT_TOKEN="$AGENT_TOKEN" sh docs/use-dkg/working-memory/read-agent-working-memory.sh
```

The same agent can POST the [example JSON](./working-memory/read-agent-working-memory.json) to `/api/query` with its bearer token after replacing `your-graph` with the graph ID.

Omit `agentAddress` for the caller's own view. An agent token can only read that agent's drafts. A node operator can set `agentAddress` in the request body to select another agent's Working Memory within a graph the operator may read. The legacy `includeWorkspace` flag aliases `includeSharedMemory`. Replace it with the explicit view for draft retrieval. Keep shared queries separate.
