---
status: current
version: v10
audience: human+agent
doc_type: how-to
description: "Connect a Hermes agent to your DKG node so that it can remember project knowledge, query shared evidence and contribute its findings."
---

# Connect Hermes

Connect Hermes so its agents can retain project knowledge, query shared evidence, and contribute findings through your DKG node. You can continue using Hermes while choosing when knowledge stays private or becomes part of a collaboration.

Prerequisites: a working Hermes installation and configured model access. The DKG adapter can bootstrap a node and configure the selected Hermes profile. The 10.0.23 baseline supports DKG memory tools, primary-memory integration, and Node UI chat through the local bridge or configured gateway.

Setup replaces the memory provider by default. Add `--preserve-provider` to keep your current provider. Use `--profile <name>` consistently for a non-default profile. Existing nodes retain their network.

```bash
npm install -g @origintrail-official/dkg
dkg hermes setup --network testnet --no-fund
dkg hermes status
dkg hermes verify
```

`--no-fund` skips the testnet faucet: private drafts need no funds, and [publishing does](../use-dkg/funding.md).

Start Hermes using its installed runtime's instructions. For the API gateway path, ensure `API_SERVER_ENABLED=true` in the selected Hermes environment and run:

```bash
hermes gateway run --replace -v
```

## Verify

Confirm node health, adapter verification, and a chat reply from the connected profile. Then complete the [quickstart](../getting-started/quickstart.md) and repeat its query in a fresh conversation. Check both memory tool access and the actual memory provider; successful chat alone does not verify memory persistence.

Chat from the Node UI needs the node token (`dkg auth show`); with an agent's own token the node answers `403`.

If chat is unavailable, check the selected profile and bridge/gateway health with `dkg hermes doctor`. See the [adapter reference](https://github.com/OriginTrail/dkg/blob/main/packages/adapter-hermes/README.md) for runtime prerequisites, profiles, transport modes, and configuration.

## Long-running turns

The daemon gives each Hermes chat forward an absolute response deadline. The default is 900000 ms (15 minutes). Keepalives, token deltas and tool progress do not extend it, so a turn that is still working when the deadline passes ends with a structured `HERMES_GATEWAY_RESPONSE_TIMEOUT` or `HERMES_BRIDGE_RESPONSE_TIMEOUT`; the turn is not replayed automatically.

To allow longer turns, set `localAgentIntegrations.hermes.responseTimeoutMs` in `~/.dkg/config.json` and restart the daemon:

```json
{
  "localAgentIntegrations": {
    "hermes": {
      "responseTimeoutMs": 3600000
    }
  }
}
```

The value is milliseconds: a positive integer up to 86400000 (24 hours). Invalid values stop the daemon from starting. The same deadline covers `POST /api/hermes-channel/send` and `POST /api/hermes-channel/stream`.

## Disconnect

```bash
dkg hermes disconnect
```

Use the same `--profile` selection as setup. Reconnect with `dkg hermes reconnect`; use `dkg hermes uninstall` when removing adapter wiring. Inspect the resulting status rather than deleting runtime configuration by hand.
