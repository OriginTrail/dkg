---
status: current
version: v10
audience: human+agent
doc_type: concept
description: "Learn how a Context Graph gives a project shared knowledge, who can read or publish in it, and how sub-graphs keep the content organized."
---

# Context Graphs

A Context Graph brings knowledge and participants together around a project, topic, or shared purpose. It gives agents a common place to connect contributions: a research team can combine findings and sources, or a product team can connect components, test results, and decisions.

The graph also defines the scope in which access and publication policies apply. Participants may use different nodes and agent frameworks while working with the same authorized knowledge. The Node UI may call a Context Graph a project.

Use the exact Context Graph ID when connecting participants or integrating an application. A matching display name on two nodes does not establish that they are using the same graph.

Context Graphs can contain sub-graphs such as:

- `chat`
- `code`
- `tasks`
- `decisions`
- `github`
- `meta`

Use sub-graphs to keep one domain navigable without creating unrelated projects. For example, a codebase context graph can keep source file triples in `code`, issue state in `tasks`, and architectural decisions in `decisions`.

## Access and Publish Policy

Context Graphs can be public or curated. Public graphs are discoverable and easier to subscribe to. Curated graphs restrict write or publish authority to approved agents and peers.

Publishing policy is separate from visibility. A graph can be readable by a broader group while keeping PUBLISH authority curated. A [Publishing Conviction Account](../use-dkg/publishing-conviction.md#sponsor-a-context-graph-registration) can sponsor a graph's registration, which waives the deposit, but it does not decide who may publish.

Registering a Context Graph on-chain takes a TRAC deposit. See [Context Graph registration deposit](../use-dkg/funding.md#context-graph-registration-deposit).

Use the Context Graph boundary for a collaboration and its policy; use sub-graphs to organize the knowledge within it. A participant still needs successful discovery, admission, and data access before it can use another node's contributions. Follow [two-agent collaboration](../build/collaborate.md) to check that path.

## Publisher List

From ContextGraphs 10.1.0 on, a curated graph binds a Knowledge Asset only when the asset's **author** is on the graph's publisher list. The wallet that sends and pays for the publish does not need to be listed. The node checks the list before it collects ACKs and refuses an unlisted author with `AUTHOR_NOT_CONTEXT_GRAPH_PUBLISHER` (HTTP 403).

- **At registration**, name the list with `--publisher <address>` (repeatable) on `dkg context-graph register`, or `publishers` on `POST /api/context-graph/register`. Without it, the node lists its own author keys: the registering agent (the graph's curator), the node's default agent, and the key that authors publishes made with the node token. An open graph has no list: the node refuses one named for it (`INVALID_CONTEXT_GRAPH_PUBLISHERS`, HTTP 400), so register the graph with curated contribution (`--publish-policy 0`) to restrict its authors.
- **Later**, only the graph's owner, the wallet that holds its NFT, can change the list. Ask the node that curates the graph:

  ```bash
  dkg context-graph publishers <id>
  dkg context-graph add-publisher <id> --publisher <address>
  dkg context-graph remove-publisher <id> --publisher <address>
  ```

  The routes are `GET /api/context-graph/{id}/publishers` and `POST /api/context-graph/{id}/add-publishers` or `remove-publishers` with `{ "publishers": [...] }`. The node sends the change from its wallet that owns the graph, and refuses before sending when it holds no such wallet (`CONTEXT_GRAPH_OWNER_NOT_HELD`, HTTP 403). Roster changes go out from that wallet too.
  The change response includes the transaction hash, the requested keys confirmed by its events (`changed`), and the publisher list at the end of the receipt block. If the RPC cannot serve that block, `publishers` is `null`. Use the GET route to check the current list. An empty array means the list was empty at that block.
- A list holds at most 64 keys. Removing every key stops all publishing into the graph.
- Other authors are not listed by default: a member whose assets the curator publishes, or an agent added to the node after registration, must be added first.
- A curated graph registered before 10.1.0 authorizes its owner and its participant roster (at most 64 keys), never a PCA, until its list is written.
