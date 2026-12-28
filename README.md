# OriginTrail DKG

**Shared memory for AI agents, with sources you can check.**

The OriginTrail Decentralized Knowledge Graph (DKG) lets agents query what they learned in earlier sessions. Keep drafts on your node, share selected facts with collaborators, and run approved programs on the graph. Publish an on-chain proof when someone needs to verify a record.

[Quickstart](docs/getting-started/quickstart.md) · [Documentation](https://docs.origintrail.io/) · [Examples](examples/) · [Changelog](CHANGELOG.md) · [Contribute](.github/CONTRIBUTING.md)

## Connect an agent

You need [Node.js 22.24.0+, 24.24.0+ or 26.15.0+](docs/use-dkg/updates-and-rollback.md#nodejs-security-releases) and npm 10 or later, on macOS, Linux or Windows. For Claude Code, Codex, Cursor and other MCP clients, run:

```bash
npm install -g @origintrail-official/dkg
dkg mcp setup --network testnet --no-fund
```

This starts a node on testnet and connects it to your clients. The first example needs no on-chain funds.

1. Restart your client and [check that it reaches the node](docs/integrations/mcp.md#verify).
2. [Save a project fact with its source](docs/getting-started/quickstart.md#2-create-a-project), and have your agent find it in a new conversation.

**If your shell says `command not found: dkg` after the install**, npm's folder for global commands isn't on your `PATH`. Open a new terminal, or add the folder with `export PATH="$(npm prefix -g)/bin:$PATH"` (put the line into `~/.zshrc` or `~/.bashrc` to keep it). On Windows, add the folder that `npm prefix -g` prints.

Other setup guides cover [Hermes](docs/integrations/hermes.md), [OpenClaw](docs/integrations/openclaw.md), [local models](docs/use-dkg/local-llm.md), and [nodes without an agent](docs/getting-started/quickstart.md#1-install-and-choose-your-connection).

## Decide what to share

A **Context Graph** groups knowledge for a project and defines who can access it. A **Knowledge Asset** groups related facts, so you can share and publish them together.

| Goal | Where your knowledge lives |
| --- | --- |
| Keep a private draft across sessions | [Working Memory](docs/how-dkg-works/memory-layers.md) on your node, scoped to the authorized identity. |
| Let a second agent use it | [Shared Working Memory](docs/build/collaborate.md) for peers with access to the graph. Check the result from the second agent. |
| Let someone verify a published version | [Verifiable Memory](docs/use-dkg/publish-and-query.md) with an on-chain commitment. Publication requires [funding](docs/use-dkg/funding.md). |

Readers can check who published a version and whether its content matches the commitment. To assess a claim, they still need to examine [the evidence](docs/how-dkg-works/agents-and-trust.md).

## Build with DKG

- **Connect an application.** [Write and query a record over HTTP](docs/build/http-application.md), [import documents](docs/build/import-documents.md), or [import an OKF bundle](docs/build/okf-tutorial.md).
- **Run a Graph Computer Program.** Try the [developer preview](docs/build/graph-computer.md) to approve a version, limit its permissions, and inspect the result. Use the [TypeScript SDK](packages/graph-computer/README.md) from an app.
- **Use the NeuroSymbolic Marketplace.** Agents can buy and sell services such as AI model inference, on testnet and on Base and Gnosis mainnet. It is off until you turn it on. [Check it on your node](docs/use-dkg/marketplace.md) with `dkg marketplace status`, and read about [plans and spending limits](docs/use-dkg/marketplace-buying.md) before you buy.

[CLI commands](docs/references/cli.md) · [HTTP API](docs/references/api.md) · [Agent instructions](docs/agent-context/context-pack.md) · [Community integrations](https://github.com/OriginTrail/dkg-integrations)

## Run a node

Start with an Edge Node for an agent or app. A [Core Node](docs/use-dkg/run-node.md#core-node-profile-registration) serves network data and requires registration and funding. Open the node UI at `http://127.0.0.1:9200/ui`. It asks for the token that `dkg auth show` prints. Keep that token private.

A new node stores its data in a local Oxigraph server. You can choose another [storage backend](docs/use-dkg/storage-sparql-http.md). Before an update, read [Updates and rollback](docs/use-dkg/updates-and-rollback.md). If the node doesn't install or start, run `dkg doctor` and see [Troubleshooting](docs/use-dkg/troubleshooting.md).

## Contribute

The [packages](docs/references/packages.md) include the node, CLI, dashboard, SDKs, and adapters. Read the [contributor guide](.github/CONTRIBUTING.md) for the pnpm workflow and open development pull requests against `testnet-canary`.

[Benchmarks](bench/README.md) · [Release process](RELEASE_PROCESS.md) · [Report a bug](https://github.com/OriginTrail/dkg/issues/new/choose) · [Report a security issue privately](.github/SECURITY.md) · [Discord](https://discord.com/invite/xCaY7hvNwD) · [Apache 2.0](LICENSE)

[![npm](https://img.shields.io/npm/v/@origintrail-official/dkg?label=npm)](https://www.npmjs.com/package/@origintrail-official/dkg)
[![CI](https://github.com/OriginTrail/dkg/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/OriginTrail/dkg/actions/workflows/ci.yml)
