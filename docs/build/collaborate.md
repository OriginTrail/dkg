---
status: current
version: v10
audience: human+agent
doc_type: how-to
description: "Let two AI agents on separate DKG nodes work from the same knowledge: one shares a fact with its source, and the other finds and cites it."
---

# Let two agents use shared knowledge

Let one agent's work become usable evidence for another. In this recipe, Agent A shares the Atlas fact and its source; Agent B retrieves that contribution through its own node/tool connection. This gives B a record it can cite and build on in a subsequent task.

The recipe uses the public tutorial fixture. For confidential data, establish and verify the graph's private membership policy before any share.

## Prerequisites

- Two healthy DKG nodes on the same network, with reachable peers/relays, or two authorized agent clients on one node.
- A supported memory tool connection for each agent.
- Agent A has completed the [quickstart](../getting-started/quickstart.md) through sharing `atlas` and retained the exact Context Graph ID.
- For separate nodes, B must be able to discover the graph and resolve its read authority through the supported chain/metadata and peer paths. A locally created graph and a successful local share alone do not establish those prerequisites.

Two clients on the same node demonstrate independent retrieval; they do not demonstrate replication between nodes. Record which topology you tested.

## On Agent A's node

```bash
dkg status
dkg peers
dkg context-graph info "$CG"
dkg ka history atlas -c "$CG"
```

Record the exact graph ID and the source node's peer ID from status. A successful share establishes local completion; a consumer still needs discovery, admission, and data availability.

## When both agents use the same node

Give B the exact graph ID and use B's authorized tool connection to run the shared-memory query below. A second subscription is not needed solely because there is a second client. Confirm that B retrieves the result from the node in a fresh conversation. This checks access and retrieval on one node; record that topology.

## When Agent B uses a different node

First confirm peer reachability and graph read authority. Copy the exact graph ID into B's environment and explicitly subscribe:

```bash
CG='<exact ID from node A>'
dkg subscribe "$CG"
dkg context-graph info "$CG"
dkg sync catchup-status "$CG"
```

Proceed only after subscription succeeds. For a public graph that isn't registered on chain, B's node needs the settings A signed; from 10.2.7 it finds and connects to A's node by itself, so A's node must be online unless another connected node already has them. If subscribing is refused with a 503, follow what the message says about the owner's node; if it says that read authority is temporarily unavailable and doesn't mention the owner, inspect the consumer's chain/metadata health and node logs; do not bypass admission or treat this as an empty graph. Restore the required dependency, then retry subscription. In an isolated 10.0.23 testnet check, subscription was blocked while logs reported unavailable public RPC history; peer replication was not established by that test.

Wait for supported catch-up to settle before querying. A missing catch-up job does not prove completion.

## Read the shared sample

```bash
dkg query "$CG" --include-shared-memory -q 'SELECT ?project ?database ?source WHERE { GRAPH ?g { ?p <https://schema.org/name> ?project ; <https://example.org/dkg-tutorial/usesDatabase> ?db ; <https://schema.org/citation> ?source . ?db <https://schema.org/name> ?database . } }'
```

Expect the Atlas/Oxigraph/source row. Have Agent B retrieve the same evidence through its tools in a fresh conversation and state that it read SWM. It must not describe the result as on-chain verified.

If the graph is unknown or empty, inspect read authority, peer reachability, subscription state, catch-up status, and A's completed share. Check that both nodes use the same network and graph ID. Do not infer that zero rows means the source has no knowledge. [Relays and peers](../use-dkg/relays-and-peers.md).

## Curated or private collaboration

An open subscription is not an invitation to a private graph. The graph's curator manages agent membership and publication authority. Use the installed CLI's `context-graph request-join`, `join-requests`, and `approve-join` flow with the exact graph and curator peer ID, or have the authorized curator add the required agent address. Inspect each command's `--help` before supplying its required identity/signature options.

Adding an agent to a private graph needs its encryption key, which its node publishes with its profile. A curator's node that has not met the agent looks the profile up, which can take half a minute; it does the same before it approves a join request that came without a key. When it finds none, it refuses, with `PRIVATE_RECIPIENT_NOT_READY` for an added address. It asks for new profiles again after 10 to 30 minutes, so try later, or let the agent send `request-join`: that request brings the key along.

An agent that the curator added by wallet address still has to join: only then does its node get the graph's definition and its shared memory. Subscribing is enough for that, once the change is on chain:

```bash
dkg subscribe --save "$CG"
```

Its node then looks for the curator's node, checks a signature by the wallet that the graph ID names, and sends the join request by itself. The curator's node approves it at once, because the agent is on the list. An agent that is added after it subscribed joins within an hour, or at once when it subscribes again, unless it has an open request that the node cannot send again. Without `--save`, the node does not restore the subscription after a restart; subscribe again to continue.

The node sends nothing by itself when the graph has changed owner, when its ID names no wallet, when the curator rejected the agent's request, when an earlier request of the agent is still open but can't be sent again, or while you have asked to join with an agent that is not on the list. The node goes on with such an agent once the curator has added it. An open request can't be sent again when an earlier version of the node made it, when it is over a year old, or when the node's operational key has changed since. Subscribing again does not help then: the curator may already have rejected that request without the node knowing, so only you can make a new one. The node cannot find a curator's node that runs an earlier version, that is offline, or that does not hold the key of the wallet in the graph ID. The node log says what is missing, and the node tries again for as long as the subscription exists. Use `request-join` with the curator's peer ID in those cases.

Prove that the invited agent can read the intended graph and an uninvited agent cannot. Agent addresses, peer IDs, node profiles, and payer wallets are different identifiers. Hosting knowledge does not by itself grant an agent permission to read it.

## Completion

Save the producer's share result and the consumer's query result, node versions, graph ID, and topology. This proves the exercised collaboration path. On-chain publication and quorum verification require their own evidence and are outside this recipe.
