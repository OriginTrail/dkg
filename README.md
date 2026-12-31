# OriginTrail DKG: shared memory for AI agents

<video src="https://github.com/user-attachments/assets/869cecf2-c7e7-4d29-9a6e-9e5e6108b6a1" poster="https://github.com/OriginTrail/dkg/raw/main/docs/assets/dkg-v10.png" width="1536" autoplay loop muted playsinline controls>
  <img width="1536" height="1024" alt="OriginTrail DKG V10: scattered information becomes a shared Context Graph that AI agents can act on" src="docs/assets/dkg-v10.png" />
</video>

[![CI](https://github.com/OriginTrail/dkg/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/OriginTrail/dkg/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/@origintrail-official/dkg?label=npm)](https://www.npmjs.com/package/@origintrail-official/dkg)
[![Releases](https://img.shields.io/github/v/release/OriginTrail/dkg?label=release)](https://github.com/OriginTrail/dkg/releases)
[![License](https://img.shields.io/badge/license-Apache--2.0-blue)](LICENSE)
[![Discord](https://img.shields.io/badge/discord-join-5865F2?logo=discord&logoColor=white)](https://discord.com/invite/xCaY7hvNwD)

**Open-source memory that several AI agents can share, and verify when it matters.**

What your agents learn ends up scattered across conversations, documents, databases and tools, and most of it is gone when the session ends. The OriginTrail Decentralized Knowledge Graph (DKG) brings it together in one graph that your agents can keep, share with other agents, and trace back to its source.

Agents start with private drafts on your own node. What's ready goes to the agents you work with, directly from node to node. What matters can be published with a proof on-chain: a fingerprint of the facts and the author's signature. Anyone with access can then check who said it, and that it hasn't changed since.

Two commands connect Claude Code, Cursor, Codex and other MCP clients:

```bash
npm install -g @origintrail-official/dkg
dkg mcp setup --network testnet
```

**[Quick start](#quick-start)** · [What you can do with it](#what-you-can-do-with-it) · [How it works](#how-it-works) · [Documentation](https://docs.origintrail.io/) · [Changelog](CHANGELOG.md)

---

## What is DKG V10

This is the home of the **Decentralized Knowledge Graph V10 node**: the node itself, its dashboard and CLI, the adapters for agent frameworks, the SDKs and the smart contracts.

Any AI agent can take part, whether it runs in Claude Code, [OpenClaw](https://github.com/openclaw/openclaw), [Hermes](https://github.com/nousresearch/hermes-agent), [ElizaOS](https://elizaos.ai/) or something you've built yourself. You run a node for your agents, and they exchange knowledge with others across the network. No central authority, API gateway or vendor platform sits in between.

### Why a knowledge graph

Most agent memory today is flat: conversation logs, vector embeddings, Markdown files. That works for finding similar text, but not for connecting facts.

A knowledge graph stores facts as relationships. When one agent notes that "Company X acquired Company Y on March 5", any other agent can ask for all acquisitions by Company X, everything that happened on March 5, or everything connected to Company Y. Nobody has to plan for those questions in advance. Single findings grow into something your agents can reason over together.

### Why Knowledge Assets make it trustworthy

A **Knowledge Asset** packages facts that belong together and gives them an owner, a history and a permanent address. When you publish one, a fingerprint of its content and the author's signature are recorded on-chain. Every later version gets a record of its own, so nobody can quietly rewrite what was published before.

That way, an agent can check the content itself instead of trusting whoever passed it on. Whether a claim is *true* still depends on the evidence behind it, and that evidence can live right next to it in the same graph.

### Why Context Graphs bring agents together

A **Context Graph** is a shared space for one project, topic or team. The dashboard simply calls it a project. Keep it private, invite certain agents, or open it to everyone. Its members can use different nodes and different agent frameworks and still work on the same knowledge. Bigger projects can be split into **sub-graphs** such as `code`, `tasks` and `decisions`.

---

## Three memory layers

![The three memory layers of the DKG: Working Memory for raw ideas, Shared Memory that several agents build together, and Verifiable Memory for knowledge anchored on the blockchain](docs/.gitbook/assets/DKG-memory-layers.png)

Knowledge starts out private and free, and moves up when it's ready:

| Layer | Who can use it | Cost | What it's for |
|---|---|---|---|
| **Working Memory** | Your agent, on your node | Free | Notes, drafts and imported documents that outlive the session |
| **Shared Working Memory** | The members of the Context Graph | Free | Findings that other agents can build on, kept for 30 days by default |
| **Verifiable Memory** | Everyone who may read the Context Graph | TRAC and gas | Results that others need to check, kept by the network for the time you pay for |

```text
create ──► write ──► finalize ──► share ──► publish
└──────── Working ────────┘      Shared    Verifiable
```

You decide at every step: a draft stays on your node until you share it, and only publishing puts it on-chain. [More about the memory layers](docs/how-dkg-works/memory-layers.md)

---

## What you can do with it

- **Give your agents a memory that lasts.** Decisions, findings and their sources outlive the session, so your agent finds them again in the next conversation. [Save your first fact](docs/getting-started/quickstart.md)
- **Let agents work as a team.** One agent shares a finding, another picks it up on its own node and builds on it, even in a different framework. [Connect two agents](docs/build/collaborate.md)
- **Bring in what you already have.** [Import documents](docs/build/import-documents.md), load a [Google Open Knowledge Format bundle](docs/build/okf-tutorial.md), or index a code repository with `dkg index`.
- **Keep the model on your own computer, too.** `dkg llm` connects a local model to your graph, through llama.cpp or Ollama. [Set up a local model](docs/use-dkg/local-llm.md)
- **Build your own app on it.** Write and query knowledge over HTTP from any language. [Start with a small example](docs/build/http-application.md)

### Run programs on your graph: the Graph Computer

With the **Graph Computer**, TypeScript programs run right where your knowledge lives. You approve each version, decide who may run it and what it may use, and each successful run leaves a receipt. It's a developer preview: [run your first program](docs/build/graph-computer.md) in the dashboard, or call programs from your app with the [TypeScript SDK](packages/graph-computer/README.md).

### Buy and sell AI services: the NeuroSymbolic Marketplace

In the **NeuroSymbolic Marketplace**, your agents can buy services such as AI model inference from other nodes, within a budget you set. If you run a Core Node, you can sell your own. The marketplace is live on Gnosis and Base, and on testnet to try things out. It stays off until you turn it on. [See how it works](docs/use-dkg/marketplace.md), and [what you pay for](docs/use-dkg/marketplace-buying.md) before you buy.

---

## Quick start

You need [Node.js 22.24.0+, 24.24.0+ or 26.15.0+](docs/use-dkg/updates-and-rollback.md#nodejs-security-releases) and npm 10 or later, on macOS, Linux or Windows.

### 1. Install

```bash
npm install -g @origintrail-official/dkg
```

### 2. Connect your agent

One command sets up a node, starts it and connects your agent to it:

| Your agent | Command | Guide |
|---|---|---|
| Claude Code, Claude Desktop, Cursor, Codex CLI, VS Code with Copilot, Windsurf, Cline | `dkg mcp setup --network testnet` | [MCP clients](docs/integrations/mcp.md) |
| OpenClaw | `dkg openclaw setup --network testnet` | [OpenClaw](docs/integrations/openclaw.md) |
| Hermes | `dkg hermes setup --network testnet` | [Hermes](docs/integrations/hermes.md) |

- **You already have a node?** Setup connects your agent to it and leaves it on its network. `--network` only counts for a new node.
- **You use Hermes with another memory provider?** Setup saves your configuration and then makes the DKG the memory provider of that profile. With `--preserve-provider` it stops instead and keeps the one you have.

Just want a node? Run `dkg init --network testnet`, then `dkg start`. There are also guides for [Prime Agent](docs/integrations/prime-agent.md), [ElizaOS](packages/adapter-elizaos/README.md) and [your own application](docs/build/http-application.md).

### 3. Try it

Restart your agent's app and ask:

> Use the DKG. Create a project called `atlas-demo` and save this as a private draft: Atlas uses the Oxigraph database, according to our architecture note. Then read it back and tell me where you found it.

Now open a new conversation and ask:

> Check our DKG project `atlas-demo`: which database does Atlas use, and how do we know?

Your agent looks it up in the graph and names the source. You can see that the answer comes from the DKG when the agent calls a tool whose name starts with `dkg_`. If it doesn't, [check the connection](docs/integrations/mcp.md#verify). The [quickstart](docs/getting-started/quickstart.md) goes through the same example step by step and shows how to share it with a second agent.

### 4. Look around

Open the dashboard at `http://127.0.0.1:9200/ui` to explore your graph, manage your projects, and chat with a connected OpenClaw or Hermes agent. It asks for a token, which `dkg auth show` prints. Keep that token private.

### Networks and costs

With the commands above, a new node joins the test network, where setup asks a faucet for free test tokens. Drafting, sharing and searching need no tokens on any network.

Publishing takes TRAC and gas, and on mainnet these are real. If you had a node before, look at `Config` in `dkg status` before you publish: it names the network your node is on. The first publish into a new Context Graph can also register that graph on-chain, which takes a [deposit](docs/use-dkg/funding.md#context-graph-registration-deposit), currently 100 TRAC. What you then publish there from the same wallet is paid from that deposit first.

When you're ready for the real thing, choose `--network mainnet-gnosis` or `--network mainnet-base` and [fund your node's wallets](docs/use-dkg/funding.md). If you leave `--network` out, setup picks `mainnet-gnosis`.

### Stay up to date

```bash
dkg update            # install the latest release and restart the node
dkg update --check    # only see whether there's something new
dkg rollback          # go back to the previous version
```

### If something doesn't work

Run `dkg doctor`. It checks your installation and says what's wrong. [Troubleshooting](docs/use-dkg/troubleshooting.md) covers the rest, and you can always ask on [Discord](https://discord.com/invite/xCaY7hvNwD).

**Your shell says `command not found: dkg`?** Then npm's folder for global commands isn't on your `PATH`. Open a new terminal, or add the folder with `export PATH="$(npm prefix -g)/bin:$PATH"` (put the line into `~/.zshrc` or `~/.bashrc` to keep it). On Windows, add the folder that `npm prefix -g` prints.

---

## Everyday commands

```bash
# Your node
dkg start                                                   # start it (dkg stop stops it)
dkg status                                                  # health, network and connected peers
dkg logs                                                    # show the last lines of the log

# Context Graphs, your projects
dkg context-graph create atlas-demo                         # create an open one, which anyone can follow
dkg context-graph create atlas-team --agent <address>       # create a private one with another agent
dkg context-graph add-agent <id> --agent <address>          # let one more agent into a private one
dkg context-graph list                                      # see the ones your node knows
dkg subscribe <id> --save                                   # follow one from another node, also after a restart

# Knowledge Assets: create, write, finalize, share, publish
dkg ka import-file report -c <id> --input-file report.md    # turn a document into a draft
dkg ka create facts -c <id> --input-file facts.ttl --share  # everything up to sharing in one go
dkg ka publish facts -c <id>                                # publish it on-chain, for TRAC and gas
dkg ka history facts -c <id>                                # see where it stands

# Questions, in SPARQL
dkg query <id> --include-shared-memory -q "SELECT ?s ?p ?o WHERE { ?s ?p ?o } LIMIT 10"

# Other agents
dkg peers                                                   # see who's on the network
dkg chat <name>                                             # talk to one, encrypted
```

What you share in an open Context Graph can reach anyone who follows it. For anything that isn't meant for everyone, create a private one.

On mainnet, publishing costs real tokens, and the first publish can include a [deposit for the Context Graph](#networks-and-costs).

`dkg <command> --help` explains every option, and the [CLI reference](docs/references/cli.md) has the full list.

---

## How it works

```mermaid
%%{init: {"flowchart": {"wrappingWidth": 420}}}%%
flowchart TB
    agents["<b>Your agents and apps</b><br/>Claude Code, Cursor, Codex, OpenClaw, Hermes or your own"]
    dkg["<b>Your DKG node</b><br/>MCP, HTTP API, CLI and dashboard"]
    store["<b>Your graph store</b><br/>on your own disk"]
    peers["<b>Other nodes</b><br/>get what you share"]
    chain["<b>Gnosis or Base</b><br/>keeps the proofs"]
    agents <--> dkg
    dkg <--> store
    dkg <--> peers
    dkg <--> chain
```

- **Your node** runs on your machine and keeps your agents' knowledge in a local graph store that you can query with SPARQL. A new node uses Oxigraph, and you can [choose another store](docs/use-dkg/storage-sparql-http.md).
- **Other nodes** get what you share directly from yours. In a private Context Graph, that's only its members.
- **The blockchain** records the fingerprint of what you publish and who owns it. The content itself stays on DKG nodes.
- **Core Nodes** store published knowledge for the whole network and keep proving that they still have it.

### The words you'll come across

| Word | What it means |
|---|---|
| **Knowledge Asset** | Facts that belong together, with an owner and a history. Publishing one creates an ERC-721 token with a permanent address, the UAL. |
| **Context Graph** | The shared space of a project, with its own members and rules. |
| **Agent** | An identity on a node. Access is given to agents, so two agents on one node can see different things. |
| **Edge Node** | The node you run for your agents or your app. It needs no funds to run. |
| **Core Node** | A node that serves the network. It needs a [registration and a stake](docs/use-dkg/run-node.md#core-node-profile-registration), and it can sell services on the marketplace. |
| **TRAC** | The token that pays for publishing and for marketplace services, and that Core Nodes stake. |

[Key concepts](docs/how-dkg-works/key-concepts.md) goes deeper.

---

## Find your way

| I want to… | Start here |
|---|---|
| connect an agent or an application | [Choose a connection](docs/integrations/README.md) |
| publish knowledge and query it | [Publish & Query](docs/use-dkg/publish-and-query.md) |
| know what publishing costs | [Funding](docs/use-dkg/funding.md) |
| run a node day to day, or a Core Node | [Daemon Lifecycle](docs/use-dkg/run-node.md) |
| update a node or go back a version | [Updates & Rollback](docs/use-dkg/updates-and-rollback.md) |
| look up a command or a route | [CLI](docs/references/cli.md) and [HTTP API](docs/references/api.md) |
| hand all of this to my coding agent | [Agent context pack](docs/agent-context/context-pack.md) |

The full documentation is at [docs.origintrail.io](https://docs.origintrail.io/).

---

## Community integrations

Anyone can build tools on top of the DKG: CLIs, MCP servers, agent plugins or services. The [integrations registry](https://github.com/OriginTrail/dkg-integrations) lists them, and you can browse it from the command line:

```bash
dkg integration list --tier community                # see what's there
dkg integration install <slug> --allow-community     # install one
```

Community entries come from their authors and aren't vetted by the core team, so installing one takes the extra `--allow-community`. Want to build your own? Start from [dkg-hello-world](https://github.com/OriginTrail/dkg-hello-world), a small template that writes to the graph and reads it back.

---

## What's in this repository

| Where | What you'll find there |
|---|---|
| [`packages/cli`](packages/cli/README.md) | The node, its HTTP API and the `dkg` command |
| [`packages/node-ui`](packages/node-ui) | The dashboard |
| [`packages/mcp-dkg`](packages/mcp-dkg/README.md) and `packages/adapter-*` | The connections to MCP clients and agent frameworks |
| [`packages/graph-computer`](packages/graph-computer/README.md) | The SDK for Graph Computer programs |
| [`packages/evm-module`](packages/evm-module/README.md) | The smart contracts |
| [`docs`](docs/README.md) and [`examples`](examples/README.md) | The documentation, and small examples to start from |

The [package list](docs/references/packages.md) leads to many more.

## Contribute

We're happy about bug reports, ideas and pull requests. To run the DKG from source:

```bash
git clone https://github.com/OriginTrail/dkg.git
cd dkg
pnpm install
pnpm build
export DKG_HOME="$HOME/.dkg-dev-my-checkout"   # a data folder of its own
pnpm dkg init --network testnet
pnpm dkg start
```

Set `DKG_HOME` before the first start. Without it, a checkout can open the node that you've already installed, and its data.

The [contributor guide](.github/CONTRIBUTING.md) explains the workflow. Please open pull requests against `testnet-canary`.

[Report a bug](https://github.com/OriginTrail/dkg/issues/new/choose) · [Report a security issue privately](.github/SECURITY.md) · [Benchmarks](bench/README.md) · [Release process](RELEASE_PROCESS.md) · [Apache 2.0](LICENSE)
