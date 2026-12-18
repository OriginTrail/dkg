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

The daemon saves chat turns in the default agent’s Working Memory. Use the local node operator token and omit `agentAddress`. The query pairs each reply with its question in the same session. It uses the latest stored reply when the turn belongs to one session. Pending or failed updates and ambiguous legacy turns retain their original reply.

```sh
dkg query agent-context --working-memory -q '
  PREFIX dkg: <http://dkg.io/ontology/>
  PREFIX schema: <http://schema.org/>
  SELECT ?turn ?user (COALESCE(?final, ?original) AS ?reply) WHERE {
    ?turn a dkg:ChatTurn ; schema:isPartOf ?session ;
          dkg:hasUserMessage ?u ; dkg:hasAssistantMessage ?a .
    ?u schema:isPartOf ?session ; schema:text ?user ; schema:dateCreated ?when .
    ?a schema:isPartOf ?session ; dkg:replyTo ?u ; schema:text ?original .
    OPTIONAL {
      ?turn schema:isPartOf ?session .
      FILTER NOT EXISTS { ?turn schema:isPartOf ?other . FILTER(?other != ?session) }
      ?transition a dkg:ChatTurnPersistenceTransition ; dkg:updatesTurn ?turn ;
        dkg:persistenceState "stored" ; dkg:assistantReply ?final ; schema:dateCreated ?at .
      FILTER NOT EXISTS {
        ?newer a dkg:ChatTurnPersistenceTransition ; dkg:updatesTurn ?turn ;
          dkg:persistenceState "stored" ; dkg:assistantReply ?text ; schema:dateCreated ?later .
        FILTER(?later > ?at || (?later = ?at && STR(?newer) > STR(?transition)))
      }
    }
  } ORDER BY DESC(?when) ?u LIMIT 10'
```

For a draft written by a registered agent, use that agent’s bearer token. This example reads the agent’s own note in `read-drafts`.

```sh
case ${AGENT_TOKEN-} in
  *[![:space:]]*)
    DKG_AUTH_TOKEN="$AGENT_TOKEN" dkg query read-drafts --working-memory -q 'SELECT ?o WHERE { <urn:note:second> <urn:note> ?o }'
    ;;
  *) echo 'Set AGENT_TOKEN to the intended agent bearer token.' >&2; false ;;
esac
```

The same agent can POST this JSON to `/api/query` with that bearer token.

```json
{"contextGraphId":"read-drafts","view":"working-memory","sparql":"SELECT ?o WHERE { <urn:note:second> <urn:note> ?o }"}
```

Omit `agentAddress` for the caller's own view. An agent token can only read that agent's drafts. A node operator can set `agentAddress` in the request body to select another agent's Working Memory within a graph the operator may read. The legacy `includeWorkspace` flag aliases `includeSharedMemory`. Replace it with the explicit view for draft retrieval. Keep shared queries separate.
