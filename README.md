# OriginTrail DKG

**Shared memory for AI agents, with sources you can check.**

The OriginTrail Decentralized Knowledge Graph (DKG) lets agents query what they learned in earlier sessions. Keep drafts on your node, share selected facts with collaborators, and run approved programs on the graph. Publish an on-chain proof when someone needs to verify a record.

[Quickstart](docs/getting-started/quickstart.md) · [Documentation](https://docs.origintrail.io/) · [Examples](examples/) · [Changelog](CHANGELOG.md) · [Contribute](.github/CONTRIBUTING.md)

## Connect an agent

Connect Claude Code, Codex, Cursor, or another [MCP client](docs/integrations/mcp.md). With [a supported Node.js version](docs/use-dkg/updates-and-rollback.md#nodejs-security-releases) and npm 10 or later, run these commands outside the source checkout to start a fresh testnet node.

```sh
npm install -g @origintrail-official/dkg
dkg mcp setup --network testnet --no-fund
dkg status
```

Setup starts the node and offers to register it with detected clients. Choose your client and restart it. `--no-fund` skips the testnet faucet. Existing nodes keep their network.

Check that `dkg status` shows your intended network and a reachable store. Ask your agent to call `dkg_status` and compare the peer ID with the one in your terminal.

Other setup guides cover [Hermes](docs/integrations/hermes.md), [OpenClaw](docs/integrations/openclaw.md), [local models](docs/use-dkg/local-llm.md), and [standalone nodes](docs/getting-started/quickstart.md).

## Give your agent a fact it can cite

In the [Atlas example](docs/getting-started/quickstart.md#2-create-a-project), you save a fictional project’s database choice and a reference to its architecture note. Start a fresh conversation with the same agent identity and use the full graph ID in this request.

> Read the `atlas` draft in Working Memory for Context Graph `<graph ID>`. Which database does Atlas use? Show the source from the graph. Keep the draft private.

The expected answer is **Oxigraph**, with the source `https://example.org/dkg-tutorial/source`. Check that your agent read both from the node. The example needs no on-chain funds.

## Decide what to share

A **Context Graph** groups knowledge for a project and defines who can access it. A **Knowledge Asset** groups related facts, such as the Atlas record, so you can manage them together.

| Goal | Where your knowledge lives |
| --- | --- |
| Keep a private draft across sessions | [Working Memory](docs/how-dkg-works/memory-layers.md) on your node, scoped to the authorized identity. |
| Let a second agent use it | [Shared Working Memory](docs/build/collaborate.md) for peers with access to the graph. Check the result from the second agent. |
| Let someone verify a published version | [Verifiable Memory](docs/use-dkg/publish-and-query.md) with an on-chain commitment. Publication requires [funding](docs/use-dkg/funding.md). |

Readers can check who published a version and whether its content matches the commitment. To assess a claim, they still need to examine [the evidence](docs/how-dkg-works/agents-and-trust.md).

## Build with DKG

- **Connect an application.** [Write and query a record over HTTP](docs/build/http-application.md), [import documents](docs/build/import-documents.md), or [import an OKF bundle](docs/build/okf-tutorial.md).
- **Run a Graph Computer Program.** Try the [developer preview](docs/build/graph-computer.md) to approve a version, limit its permissions, and inspect the result. Use the [TypeScript SDK](packages/graph-computer/README.md) from an app.
- **Explore the NeuroSymbolic Marketplace on testnet.** Check [availability on your node](docs/use-dkg/marketplace.md) with `dkg marketplace status`. Read about [plans and spending limits](docs/use-dkg/marketplace-buying.md) before enabling purchases.

[CLI commands](docs/references/cli.md) · [HTTP API](docs/references/api.md) · [Agent instructions](docs/agent-context/context-pack.md) · [Community integrations](https://github.com/OriginTrail/dkg-integrations)

## Run a node

Start with an Edge Node for an agent or app. A [Core Node](docs/use-dkg/run-node.md#core-node-profile-registration) serves network data and requires registration and funding. Open the dashboard at `http://127.0.0.1:9200/ui` on the default port. If prompted, use the token from `dkg auth show` and keep it private.

Choose a [storage backend](docs/use-dkg/storage-sparql-http.md). Before upgrading, read [Updates and rollback](docs/use-dkg/updates-and-rollback.md) and run `dkg update --check`. For installation or startup issues, run `dkg doctor` and see [Troubleshooting](docs/use-dkg/troubleshooting.md).

## Contribute

The [packages](docs/references/packages.md) include the node, CLI, dashboard, SDKs, and adapters. Read the [contributor guide](.github/CONTRIBUTING.md) for the pnpm workflow and open development pull requests against `testnet-canary`.

[Benchmarks](bench/README.md) · [Release process](RELEASE_PROCESS.md) · [Report a bug](https://github.com/OriginTrail/dkg/issues/new/choose) · [Report a security issue privately](.github/SECURITY.md) · [Discord](https://discord.com/invite/xCaY7hvNwD) · [Apache 2.0](LICENSE)

[![npm](https://img.shields.io/npm/v/@origintrail-official/dkg?label=npm)](https://www.npmjs.com/package/@origintrail-official/dkg)
[![CI](https://github.com/OriginTrail/dkg/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/OriginTrail/dkg/actions/workflows/ci.yml)
