---
status: current
version: v10
audience: human+agent
doc_type: how-to
description: "Connect a live Prime Intellect Prime Agent session to the DKG Node UI for chat, and see what the connection does and doesn't support."
---

# Connect Prime Agent

Bring a live **Prime Intellect Prime Agent** session into the DKG Node UI so you can work with it alongside your node's projects and connected agents. The adapter handles setup, discovery, authenticated transport, and streaming chat.

At the 10.0.23 baseline, this connection supplies chat transport. Reading or contributing DKG knowledge requires a separate supported memory-tool connection or an explicit node client; automatic primary-memory integration and a model-facing DKG Python skill are not supplied by this bridge.

Prerequisites: Prime Agent installed and usable, an initialized and running DKG node, and its local auth token. Prime Agent setup does not offer the same node/bootstrap flags as Hermes or OpenClaw.

```bash
# Only for a fresh DKG node:
dkg init --role edge --network testnet
dkg start

# Connect the installed Prime Agent runtime:
dkg prime-agent setup
dkg prime-agent verify
dkg prime-agent status
```

Start or reload a Prime Agent session so the installed extension runs. Open the DKG Node UI's connected-agents panel and connect Prime Agent. An installed adapter with no live session is an idle state, not a successful conversation connection.

## Verify the session

Send a message from the Node UI and confirm that it reaches the Prime Agent session you are using and streams a reply. With multiple live sessions, unaddressed messages route to the most recently active session. An explicit session ID overrides that routing; the current panel has no session picker.

Chat from the Node UI needs the node token (`dkg auth show`); with an agent's own token the node answers `403`.

Use `dkg prime-agent doctor` for diagnostics. The bridge binds loopback and requires a bridge token. A busy session can return `429`; let the existing turn finish before resending. Setup/reload problems and upstream runtime assumptions are documented in the [adapter reference](https://github.com/OriginTrail/dkg/blob/main/packages/adapter-prime-agent/README.md).

For the [memory quickstart](../getting-started/quickstart.md), use a separate supported MCP/framework memory connection or your own explicit node client. This bridge alone supplies chat transport.

## Disconnect or remove

```bash
dkg prime-agent disconnect
dkg prime-agent status
# If removing the integration entirely:
dkg prime-agent uninstall
```

Use `--agent-dir` and `--profile` consistently when you configured a non-default runtime directory/profile. Reconnect with `dkg prime-agent reconnect`. Setup preserves the original settings and uninstall removes the adapter's extension entry; graph data remains on the DKG node.
