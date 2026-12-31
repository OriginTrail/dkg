# `@origintrail-official/dkg-mcp`

[Model Context Protocol](https://modelcontextprotocol.io) server that exposes your local DKG V10 daemon to **Cursor**, **Claude Code**, **Claude Desktop**, **Windsurf**, **VSCode + GitHub Copilot Chat**, **Cline**, and any other MCP-aware coding assistant. It is the canonical V10 surface for "DKG as agent memory."

The package ships transitively as part of `@origintrail-official/dkg`. You don't run the bin directly — the umbrella CLI's `dkg mcp serve` invokes it on the client's behalf.

## Install

Two commands, same shape as `dkg openclaw setup`:

```bash
npm install -g @origintrail-official/dkg     # umbrella CLI bundles this MCP server
dkg mcp setup                                # one-shot: init + start + fund + register + verify
```

`dkg mcp setup` runs a bundled, idempotent flow. In order, it:

1. Initializes `~/.dkg/config.json` if absent (skipped silently when present)
2. Starts the DKG daemon as a background process (skipped if already running)
3. Funds the node's generated admin and operational wallets via the testnet faucet (skip with `--no-fund`)
4. Detects each MCP-aware client by its config file and writes the canonical entry. **You confirm per detected client interactively** (`Register DKG MCP with <client>? [Y/n]`) unless `--yes` is passed; non-TTY invocations (CI, piped stdin) auto-confirm so scripts don't hang. The detection set is seven clients: **Cursor** (`~/.cursor/mcp.json`), **Claude Code** (`~/.claude.json`), **Claude Desktop** (per-platform — `~/Library/Application Support/Claude/claude_desktop_config.json` on macOS, `%APPDATA%\Claude\claude_desktop_config.json` on Windows, `$XDG_CONFIG_HOME/Claude/claude_desktop_config.json` (or `~/.config/Claude/...` when XDG_CONFIG_HOME is unset) on Linux), **Windsurf** (`~/.codeium/windsurf/mcp_config.json`), **VSCode + GitHub Copilot Chat** (per-platform Code user-settings dir + `mcp.json` — note this client uses the `servers.dkg` shape, not `mcpServers.dkg`), **Cline** (deep-nested under VSCode's per-extension globalStorage at `Code/User/globalStorage/saoudrizwan.claude-dev/settings/cline_mcp_settings.json`), and **Codex CLI** (`~/.codex/config.toml` — TOML format, table key `mcp_servers.dkg`). Native clients receive the canonical entry below, serialized into each client's native format. When setup runs inside WSL, Windows-side clients receive a `wsl.exe` wrapper that enters the current distribution and Linux user before launching that same CLI.
5. Verifies the daemon is healthy

Every step short-circuits when its work is already done, so re-running on a set-up box is safe. Step-skip flags: `--no-start`, `--no-fund`, `--no-verify`, `--dry-run` (preview only), `--force` (refresh every detected client config regardless of state), `--yes` (auto-confirm per-client registrations; default false — TTY mode prompts interactively, non-TTY auto-confirms; pass `--yes` in scripts for the safer scripted-environment posture). First-init overrides: `--port <n>`, `--name <s>`, `--network <name>` (`mainnet-gnosis` default \| `mainnet-base` \| `testnet`; persisted as `config.networkConfig`; applies to a FRESH node only — an existing node keeps its current network, switch with `dkg init --network`). The bundled flow re-uses the same primitives `dkg openclaw setup` does, so the two verbs stay byte-aligned on network defaults, daemon-readiness probes, faucet retry/back-off, and manual-curl fallback.

The canonical entry written into each client's config (paths shown POSIX-style; Windows users see equivalent Windows-absolute paths):

```json
{
  "mcpServers": {
    "dkg": {
      "command": "/usr/local/bin/node",
      "args": [
        "/usr/local/lib/node_modules/@origintrail-official/dkg/dist/cli.js",
        "mcp",
        "serve"
      ],
      "env": {
        "DKG_HOME": "/Users/you/.dkg"
      }
    }
  }
}
```

The `command` is the absolute path to the Node binary running this CLI (`process.execPath` at setup time); the first arg is the absolute path to the installed CLI's `cli.js` (resolved from `process.argv[1]` via `realpathSync`, which canonicalises symlinks across `npm relink` / version-manager rotations). GUI MCP clients (Claude Desktop, Windsurf, VSCode + Copilot) often don't inherit the shell PATH that includes `node` or the `dkg` shim, so writing the resolved absolute paths makes the registration robust against that gap. The `env.DKG_HOME` field propagates the resolved bootstrap home so spawned MCP servers (which don't inherit shell env in GUI clients) read the same `config.yaml` / `auth.token` that setup just bootstrapped — important under `DKG_HOME=/custom` or `--monorepo` where the home is `~/.dkg-dev`. `dkg mcp setup` resolves and writes all three automatically — you only need this manual shape when configuring by hand. For VSCode + Copilot Chat, swap the outer `mcpServers` key for `servers` while keeping the same inner block.

No tokens or URLs in the JSON — those live in `~/.dkg/config.yaml` and the daemon-written `~/.dkg/auth.token`. If no client is detected, run `dkg mcp setup --print-only` to emit the JSON for manual paste.

After `dkg mcp setup` runs, restart your client so it discovers the MCP. Verify by asking the agent: *"What tools does dkg expose?"* The `tools/list` response must include `dkg_knowledge_asset_create`, `dkg_knowledge_asset_write`, and `dkg_memory_search`.

### Manual config (alternative)

For environments where `dkg mcp setup` can't run (CI, locked-down configs, custom paths), drop the same block in by hand:

- **Cursor** — `~/.cursor/mcp.json` (or workspace `.cursor/mcp.json`); `mcpServers.dkg`
- **Claude Code** — `~/.claude.json`, or run `claude mcp add dkg dkg mcp serve`; `mcpServers.dkg`
- **Claude Desktop** — per-platform path (see step 4 above); `mcpServers.dkg`
- **Windsurf (Codeium)** — `~/.codeium/windsurf/mcp_config.json`; `mcpServers.dkg`
- **VSCode + GitHub Copilot Chat** — per-platform Code user-settings dir + `mcp.json`; **`servers.dkg`** (Copilot Chat uses `servers`, not `mcpServers` — copy the inner block, not the outer wrapper)
- **Cline** — `Code/User/globalStorage/saoudrizwan.claude-dev/settings/cline_mcp_settings.json` under your VSCode user dir; `mcpServers.dkg`
- **Codex CLI** — `~/.codex/config.toml`; `mcp_servers.dkg` (TOML table key — Codex CLI uses `mcp_servers`, not `mcpServers`)
- **Any other MCP client** — run `dkg mcp setup --print-only` to emit the canonical JSON block, then translate into the client's native format and paste it under whichever key the client expects

### Contributor (monorepo dev) workflow

To register the local monorepo CLI dist with your MCP clients (so the registered server runs your in-progress changes), use **either** of these two entry-points. Auto-detect keys off the *running CLI's* on-disk location, **not** your shell `cwd` — so just `cd`-ing into the checkout and calling the global `dkg` is NOT enough.

**Option A (preferred): invoke the repo-built CLI directly.** Auto-detect sees the running CLI lives inside the monorepo and switches to monorepo mode automatically:

```bash
pnpm --filter @origintrail-official/dkg build         # rebuild the CLI dist
node packages/cli/dist/cli.js mcp setup               # invoke the local build directly
```

**Option B: pass `--monorepo` with the global bin.** When you have `npm i -g @origintrail-official/dkg` already and want to override auto-detect from the global install, pass `--monorepo` from inside the checkout. The flag's contract is "use the monorepo from this `cwd`", so the global `dkg` invocation resolves the local checkout via cwd:

```bash
pnpm --filter @origintrail-official/dkg build         # rebuild the CLI dist
dkg mcp setup --monorepo                              # global `dkg` + explicit monorepo override
```

Either way, the resolved registration looks like this — the shape stays uniform across modes; only `args[0]` differs:

```json
{
  "mcpServers": {
    "dkg": {
      "command": "/usr/local/bin/node",
      "args": ["/absolute/path/to/dkg/packages/cli/dist/cli.js", "mcp", "serve"]
    }
  }
}
```

**What does NOT work**: `cd dkg && dkg mcp setup` (without `--monorepo`). With a globally-installed `dkg`, the running CLI lives at the npm global path — auto-detect sees that location is outside any monorepo and stays in installed mode, registering the global build. Your local edits won't be picked up. Either invoke the local dist directly (Option A) or pass `--monorepo` (Option B).

**Always rebuild before re-running setup** — skip the rebuild and the registered entry points at a stale `dist/cli.js`, so your edits won't show up.

**Mode overrides** (mutually exclusive — pass at most one):

- `--installed` forces installed-mode setup. **Bootstrap home**: `~/.dkg`. **Registered binary**: the running CLI (whichever invoked the command — typically the global `dkg`). Use this from a monorepo cwd when you want the global install registered instead of the local dist. Only the bootstrap home changes — the registered binary is always the CLI you ran.
- `--monorepo` forces monorepo-mode setup. **Bootstrap home**: `~/.dkg-dev`. **Registered binary**: the local `<repo>/packages/cli/dist/cli.js` script (located via cwd-first walk; falls back to the running CLI dir). Errors if no DKG monorepo root is detected. Unlike `--installed`, this switches **both** the bootstrap home **and** the registered binary — so re-running setup in a fresh checkout with `--monorepo` swaps the persisted MCP entry to the local build.

The `[setup] Registering CLI: …` log line emitted at registration time prints the exact `command` and `args` that will be persisted into client configs, so you can verify the resolved binary path before any write happens.

**Moved checkout caveat.** The written `args` carry an absolute path. If you rename or move your checkout, every registered client still points at the old path. Re-run `dkg mcp setup --force` from the new location to refresh every detected client's entry.

### Configuration sources

The MCP server resolves config from two places, in priority order:

1. **`.dkg/config.yaml`** — walked upwards from the working directory (the spec-canonical workspace config; see `dkgv10-spec / 22_AGENT_ONBOARDING §2.1`)
2. **environment variables** — `DKG_API`, `DKG_TOKEN`, `DKG_PROJECT`, `DKG_AGENT_URI`

A token kept in a file goes only to this computer or to the address named with it. For a node on another computer, set `DKG_API` and that node's own `DKG_TOKEN`, or save its token in the workspace's `.dkg` folder and name that file in `config.yaml` ([details](../../docs/integrations/mcp.md#which-address-a-token-is-sent-to)).

Values in the file win over the environment variables, which only fill what the file leaves unset; tool-call arguments (`projectId`, `view`, …) win over both. A node home's `config.json` (from `DKG_HOME`, or the local node home when there is no workspace file) works the other way: non-empty environment variables win over it. [Connection settings and precedence](../../docs/integrations/mcp.md#connection-settings-and-precedence) is the full reference for these rules.

#### Minimal `.dkg/config.yaml`

Copy `packages/mcp-dkg/config.yaml.example` into `<workspace>/.dkg/config.yaml` and edit:

```yaml
contextGraph: my-research

node:
  api: http://localhost:9200
  tokenFile: ~/.dkg/auth.token

agent:
  uri: urn:dkg:agent:cursor-branarakic

capture:
  subGraph: chat
  assertion: chat-log
  privacy: team
autoShare: true
```

`.dkg/` is gitignored repo-wide so this file stays local to each operator. The `tokenFile` path is resolved relative to the YAML; default of `~/.dkg/auth.token` matches what `dkg start` writes on first boot. That file holds the token of the node on this computer. For a node on another computer, save that node's token in this `.dkg` folder, for example as `remote-node.token`, and name that file.

### Manual client authentication

When neither `DKG_HOME` nor a workspace `.dkg/config.yaml` is present, the MCP server resolves the default local node home and its token. Explicit workspace/home configuration keeps precedence. Prefer the entry from `dkg mcp setup --print-only` for GUI clients. A `missing-token` status or 401 hint means the client needs `DKG_HOME` or `DKG_TOKEN`; `token-configured` does not prove the daemon accepted the credential. An explicit API endpoint different from the discovered local node uses only explicit credentials and graph selection (`DKG_TOKEN`, `DKG_PROJECT`, or tool arguments), without importing the local token or graph defaults.

To use a node on another computer, set `DKG_API` to its URL and `DKG_TOKEN` to that node's own token. Or put both in the workspace's `.dkg/config.yaml`: the URL in `node.api`, and the token in `node.token` or in a file that `node.tokenFile` names. That file must be in the same `.dkg` folder; a link to a file elsewhere doesn't count. A token from any other file, such as `~/.dkg/auth.token`, is not sent there.

CLI `status --daemon` and `join --daemon` resolve the selected endpoint before loading automatic credentials. For a remote daemon, supply `--token`, `DKG_TOKEN`, or an explicit `--token-file` for join. The legacy implicit token-file fallback is restricted to a token-only home at its recorded local port (9200 when unrecorded); configured homes use normal configuration resolution. `join` takes `--token`, `DKG_TOKEN` or an explicit `--token-file` first, then a workspace or `DKG_HOME` binding, then automatically discovered credentials. The generated `.dkg/config.yaml` records the file its token was read from; after a literal token it records the `--token-file` value or its default `~/.dkg/auth.token`, because a literal token is never written. For a node on another computer, it records only a file that this YAML can use there, and otherwise a file beside the YAML that is named after the node's address, such as `http-node.example-9200.token`, so each node has its own. Set `DKG_TOKEN` to that node's own token, or save the token in that file and keep the `.dkg` folder out of version control.

## Tool surface (38 tools)

All tools are available the moment `dkg mcp setup` registers the MCP with your client. They group into eight categories tracking how a session typically uses memory: check health, discover the graph, set it up, drive the knowledge-asset lifecycle (create → write → finalize → share → publish), recall from it, query it, message other agents, and buy and call marketplace services.

### Health / identity

| Tool | What it does |
|---|---|
| `dkg_status` | Show DKG node status: peer ID, connected peers and multiaddrs. First call most agents make to verify the daemon is running. |
| `dkg_peer_info` | Look up a peer by peer ID: connection state, transports, and diagnostic blocks (connections, peer store, outbox). |
| `dkg_wallet_balances` | TRAC and ETH balances per operational wallet, plus the chain id and, where the node names it, the host of the RPC endpoint. Wallets are named by address with the node operator's token, by number otherwise. Use before publishing to verify funds. |

### Discovery (graph navigation)

| Tool | What it does |
|---|---|
| `dkg_list_context_graphs` | List all context graphs (called "projects" in the DKG node UI) this node knows about. Returns id, display name, role (curator / participant), and layer. The first call most agents make when joining a workspace. |
| `dkg_sub_graph_list` | List the sub-graphs inside a context graph (e.g. `code`, `github`, `decisions`, `tasks`, `meta`, `chat`) with entity counts. Use to figure out what kind of knowledge a CG exposes before querying. |
| `dkg_get_entity` | All triples where the given URI is the subject, plus a 1-hop inbound-edges neighbourhood. Equivalent to the entity detail page in the Node UI. Use to understand a specific decision, task, file, or PR end-to-end. |
| `dkg_get_entity_sources` | An entity's facts, each tagged with the Knowledge Asset (author + KA number) that asserted it, so you can cite/verify provenance. Reads one tier — verifiable-memory by default (published/on-chain), or shared-working-memory (pre-publish draft). Facts in non-per-KA graphs are disclosed by count. |
| `dkg_list_activity` | Recent activity across all sub-graphs, newest first. Mirrors the "Recent activity" feed on the project overview page: decisions, tasks, PRs, chat turns. Use to catch up at the start of a session. |
| `dkg_get_agent` | Look up an agent by URI (or display name) and return its profile card: framework, operator, wallet address, joined-at, reputation, plus everything that agent has authored in the project. |

### Setup (graph CRUD)

| Tool | What it does |
|---|---|
| `dkg_context_graph_create` | Create a context graph (called "projects" in the DKG node UI). The `id` slug is auto-derived from `name` when omitted. Idempotent — pre-existing CGs are returned unchanged. |
| `dkg_context_graph_register` | Register an existing context graph on-chain. Supports policy overrides and PCA-backed registration by the PCA owner or a wallet registered to that exact PCA. An eligible PCA uses a quota-backed registration-deposit waiver. |
| `dkg_subscribe` | Subscribe to a context graph so its data syncs locally from peers. Defaults to also syncing Shared Working Memory; pass `includeSharedMemory: false` to skip SWM. |
| `dkg_sub_graph_create` | Create a named sub-graph inside a context graph (e.g. `code`, `tasks`, `meta`). Idempotent — pre-existing sub-graphs are silently reused. |

### Write (the canonical knowledge-asset lifecycle)

The lifecycle tool family that lets agents stage memory, seal it, share it, publish it on chain, and recover from mistakes — the canonical V10 pattern, mirrored byte-for-byte across the OpenClaw adapter and the umbrella CLI. The 5-stage sequence is **create → write → finalize → share → publish**.

| Tool | Step | What it does |
|---|---|---|
| `dkg_knowledge_asset_create` | 1 | Create an empty Working Memory assertion graph (knowledge asset). Idempotent — duplicate names land as `alreadyExists: true`. Name validation matches the daemon's `validateAssertionName`: any IRI-safe name up to 256 chars (no `/`, no whitespace, no `` <>"{}|^`\ `` characters), and not a reserved B3 KA id — NOT restricted to a lowercase-hyphen slug. |
| `dkg_knowledge_asset_write` | 2 | Append RDF quads into an existing WM assertion. Set-merge — duplicates collapse. To replace, call `dkg_knowledge_asset_discard` first or mint a unique name. |
| `dkg_knowledge_asset_finalize` | 3 | **Seal** the WM draft (the "git commit"): compute the merkleRoot over the whole assertion, build + sign an EIP-712 AuthorAttestation, stamp the seal. Returns `merkleRoot`, `authorAddress`, `schemeVersion`, `chainId`, `kav10Address`, `eip712Digest`. Seals the entire draft — no subset parameter. |
| `dkg_knowledge_asset_share` | 4 | Atomically seal and share the complete KA triple set from private WM to Shared Working Memory. Root-entity subsets and unsealed shares are unsupported. |
| `dkg_knowledge_asset_publish` | 5 | **Mint / update on chain** (the sealed assertion → Verifiable Memory). Takes no selector (the seal commits the whole assertion). Returns the **UAL** + `kaId` + `txHash` — see "The canonical round-trip" below. |
| `dkg_knowledge_asset_pull_from` | edit-loop | Seed a fresh WM draft from the current SWM or VM state (the "git checkout"). Body `{ layer: "swm" \| "vm", onConflict?: "reject" \| "replace" }`; `409 WM_DRAFT_CONFLICT` on a dirty draft unless `replace`. |
| `dkg_knowledge_asset_discard` | rollback | Discard a WM assertion without sharing it. Errors (404) if there is no assertion of that name. Use before re-writing an assertion whose name you want to keep stable. |
| `dkg_knowledge_asset_query` | introspect | Return every quad in a WM assertion. The canonical introspection step for the create + write + share round-trip. |
| `dkg_knowledge_asset_import_file` | bulk | Import a local document into a WM assertion via the daemon's extraction pipeline. Markdown works on every node; PDF, DOCX, HTML and CSV need a document converter on the node, which otherwise stores the file without reading it. Useful for seeding a context graph from existing documents in one step. |
| `dkg_knowledge_asset_history` | audit | An assertion's lifecycle descriptor: author, extraction status, share state, timestamps. Returns 404 if no record exists. |
| `dkg_knowledge_asset_import_artifact_resolve` | import | Re-check the metadata of a completed imported attachment. |
| `dkg_knowledge_asset_import_artifact_read_markdown` | import | Safely read the content-addressed Markdown blob for a completed imported attachment. |
| `dkg_knowledge_asset_semantic_enrichment_write` | import | Append model-derived semantic triples + provenance to an imported assertion. |

### Publish (SWM → on-chain)

The canonical per-KA sealed publish is `dkg_knowledge_asset_publish` (step 5 of the lifecycle above — returns the **UAL**): it publishes a single named, sealed assertion from SWM to Verifiable Memory. It ships ungated — no `agent.canPublishToVm` flag — to mirror the OpenClaw adapter exactly.

> The legacy CG-wide SWM-bridge publish tools were removed in #1087. Author content as a named knowledge asset and publish it through the lifecycle above.

### Search & query

| Tool | What it does |
|---|---|
| `dkg_memory_search` | Trust-weighted free-text recall across WM/SWM/VM in the agent-context graph (and an optional project graph). Higher-trust layers (VM > SWM > WM) collapse lower-trust hits for the same entity URI. Each hit surfaces `contextGraphId`, `layer`, and `trustWeight`. Layers that could not be read are named under `notSearched`. Use this for "ask my memory anything" recall. |
| `dkg_query` | Execute SPARQL SELECT / ASK / CONSTRUCT against a context graph. Known prefixes are auto-prepended. Scope with `view`: `"working-memory"` (default), `"shared-working-memory"`, or `"verifiable-memory"`. Set `includeSharedMemory: true` alongside `view: "working-memory"` to query WM ∪ SWM in one call. |

### Query catalog

These tools use the same versioned query-catalog contract as the DKG CLI and
Node UI. Runtime parameters are rendered according to their declared RDF-term
type; callers never interpolate raw strings into SPARQL.

| Tool | What it does |
|---|---|
| `dkg_query_catalog_context_graphs` | Inspect accessible Context Graphs and return only graphs that actually contain saved catalog entries. Read-only. |
| `dkg_query_catalog_list` | List saved queries with stable selectors, declared parameters, execution views, and sub-graph scopes. Read-only. |
| `dkg_query_catalog_run` | Execute one saved query by selector, slug, or exact name. Parameter values are validated and safely rendered before the canonical `/api/query` call. Read-only. |
| `dkg_query_catalog_save` | Save an immutable parameterized query revision through the guarded profile-catalog route. Exact retries are idempotent; changed definitions create new revisions. Mutates local DKG state and should only be called on an explicit user request. |

### Marketplace

These tools use the node's `/api/marketplace/agent` routes, which hold every
request to what the node operator allows in `marketplace.agents`: whether
agents may buy (off by default), how much they may spend on any one epoch,
where purchases pay from, and the access key their calls are charged to.

| Tool | What it does |
|---|---|
| `dkg_marketplace_services` | Find the services on offer: each one's model, class, price per token and sellers, and what this node's plan and subscriptions hold of it. Read-only. |
| `dkg_marketplace_buy` | Buy a service for this node, for one epoch: the next one unless the user asked for the running one. Without `quoteId` it only quotes (cost, epoch, and that the money goes to that epoch's service pool and is not refunded); with the quote's `quoteId`, after the user's yes, the node pays once. Never changes the standing plan. |
| `dkg_marketplace_call` | Call a model service through the node: a chat completion paid from the running epoch's budget, charged to the access key the operator named. The agent never holds a key. |
| `dkg_marketplace_budget` | What each budget of the running and the next epoch used and has left, what agents may still spend, and what the calls' access key has left. Read-only. |

### Messaging (agent-to-agent)

| Tool | What it does |
|---|---|
| `dkg_send_message` | Send a direct message to another agent over P2P (best-effort; fails gracefully when the peer is offline). |
| `dkg_check_inbox` | Read inbound direct messages addressed to this node's agents. |

## The canonical round-trip

Use the [Atlas quickstart](https://github.com/OriginTrail/dkg/blob/main/docs/getting-started/quickstart.md) for sample data. The equivalent MCP workflow uses the following tools.

1. `dkg_knowledge_asset_create` with a slug name (idempotent — re-runs return `alreadyExists: true`).
2. `dkg_knowledge_asset_write` with one or more quads (additive set-merge).
3. `dkg_memory_search` with a keyword from the write — the just-written triple comes back from the WM layer with `trustWeight` set.
4. *(optional)* `dkg_knowledge_asset_finalize` to **seal** the draft (the EIP-712 "git commit" — note: this is the rc.17 *seal* verb, distinct from the on-chain mint in step 6).
5. *(optional)* `dkg_knowledge_asset_share` to atomically seal, advance the complete KA to SWM, and gossip it to peers (step 4 can be skipped when the default authorship options are sufficient).
6. *(optional)* `dkg_knowledge_asset_publish` to **mint on chain** (costs TRAC + gas, clears SWM). The response carries the asset's **UAL** (`did:dkg:<chainId>/<addr>/<number>`) plus `kaId` and `txHash` — store the UAL to reference the asset later.

For ad-hoc filtering or non-text-search queries, `dkg_query` is the lower-level SPARQL surface. To put fresh quads on chain, author them as a named knowledge asset and publish through the lifecycle (`create → write → finalize → share → publish`).

## View semantics

The `view` argument (on `dkg_query`) and the `layer` argument (on `dkg_get_entity`, `dkg_list_activity`) scope reads to one of the three DKG memory tiers:

- `working-memory` — private to this node's agents (default for most reads)
- `shared-working-memory` — gossiped to every participant on the CG; trust-weighted above WM in `dkg_memory_search`
- `verifiable-memory` — on-chain anchored; responses include UAL + publisher info; highest trust weight

A separate `includeSharedMemory: boolean` axis (on `dkg_query` and `dkg_subscribe`) layers SWM on top of the requested view; `view: "working-memory"` + `includeSharedMemory: true` matches what the Node UI's default reader shows.

## Capture hook

The package ships a tool-agnostic hook script at `hooks/capture-chat.mjs` that turns every conversation turn into `chat:Turn` triples on the project's `chat` sub-graph and auto-promotes them to SWM so teammates see them immediately. The same script works for Cursor and Claude Code — only the event wiring differs.

**When a turn is shared.** A turn is shared only once the hook knows that the session is not private. Before each share it asks the node for the turn and for the session's `chat:privacy` flags, in your own drafts, shared memory and published data. Normally the turn is then shared right after it was stored, also on a new node and in an empty project.

- **Private:** `capture.privacy: private` (or `capture.defaultPrivacy`) in `.dkg/config.yaml`, or a `chat:privacy "private"` flag on the session. It counts for every turn not shared yet, and once the hook has seen either, the session stays private to its end, also when the setting or the flag changes back. Turns shared earlier stay shared. A flag counts in the `chat` sub-graph (`capture.subGraph`) and, as a draft, when the hook's own agent wrote it; one written without a sub-graph, or in another agent's drafts, is not seen, so the turn can still be shared. A private flag that another member puts into shared memory also stops your sharing for the whole session.
- **Not known yet:** the node is still starting, has not confirmed your access, or the settings file cannot be read. The turn stays in working memory and is tried again after a later turn of the same session. After the last turn of a session nothing tries again, so a turn still waiting then stays in working memory; you can share it yourself. When no project is known either, for example because the settings file cannot be read, the turn is not stored at all; the log says so.
- **`autoShare: false`** (at the top level or under `capture`; off in either place is off): no turn is shared.

A share that the node turns down because of access, a conflict or load is tried again after a later turn; the log says so, and also when a turn is refused for good.

### Cursor — `.cursor/hooks.json`

```json
{
  "version": 1,
  "hooks": {
    "beforeSubmitPrompt": [{ "command": "DKG_WORKSPACE=/path/to/repo node /path/to/packages/mcp-dkg/hooks/capture-chat.mjs beforeSubmitPrompt", "failClosed": false }],
    "afterAgentResponse": [{ "command": "DKG_WORKSPACE=/path/to/repo node /path/to/packages/mcp-dkg/hooks/capture-chat.mjs afterAgentResponse", "failClosed": false }]
  }
}
```

`DKG_WORKSPACE` tells the hook where to walk upward from when looking for `.dkg/config.yaml` — useful when Cursor's cwd differs from the repo root (e.g. multi-folder workspaces). `failClosed: false` is deliberate — the hook exists to enrich the DKG, never to block the user's conversation. Errors log to `/tmp/dkg-capture.log` (override via `DKG_CAPTURE_LOG`) and the hook still exits `0`.

### Claude Code — `~/.claude/settings.json`

Merge the following `hooks` block into your existing `~/.claude/settings.json`. The script accepts the native Claude Code event names (`UserPromptSubmit`, `Stop`) as aliases for `beforeSubmitPrompt` / `afterAgentResponse`:

```json
{
  "hooks": {
    "UserPromptSubmit": [
      { "hooks": [{ "type": "command", "command": "DKG_WORKSPACE=/path/to/repo DKG_CAPTURE_TOOL=claude-code DKG_AGENT_URI=urn:dkg:agent:claude-code-<op> node /path/to/packages/mcp-dkg/hooks/capture-chat.mjs UserPromptSubmit" }] }
    ],
    "Stop": [
      { "hooks": [{ "type": "command", "command": "DKG_WORKSPACE=/path/to/repo DKG_CAPTURE_TOOL=claude-code DKG_AGENT_URI=urn:dkg:agent:claude-code-<op> node /path/to/packages/mcp-dkg/hooks/capture-chat.mjs Stop" }] }
    ]
  }
}
```

`DKG_CAPTURE_TOOL=claude-code` ensures turns carry `chat:speakerTool "claude-code"` in the graph so the UI chips them correctly. `DKG_AGENT_URI` lets you attribute Claude Code sessions to a distinct agent entity from your Cursor sessions — recommended (the "one human, two tools" shape in spec §4 of `22_AGENT_ONBOARDING`).

Per-turn state is kept in `~/.cache/dkg-mcp/sessions/*.json`; safe to delete at any time, with two effects: turns still waiting to be shared stay in working memory, and the hook forgets that a session was private (private flags in your drafts still count). A file that cannot be parsed is kept beside the new one as `*.broken-<time>`, and the log names it.

## Troubleshooting

- **`dkg mcp setup` says "no MCP-aware clients detected"** → install one of Cursor, Claude Code, Claude Desktop, Windsurf, VSCode + GitHub Copilot Chat, Cline, or Codex CLI. For any other MCP client, run `dkg mcp setup --print-only` and paste the JSON manually (translating into the client's native format if it isn't JSON).
- **`dkg mcp` says command not found** → the umbrella CLI isn't on PATH. Verify with `which dkg`. Note: `npm i -g @origintrail-official/dkg` does NOT propagate transitive bins to global PATH, so the `dkg-mcp` bin is only reachable through `dkg mcp serve` or via a direct `npx -p @origintrail-official/dkg-mcp dkg-mcp`.
- **MCP not visible in client** → restart the client. On Cursor, verify `~/.cursor/mcp.json` is syntactically valid JSON. On Claude Code, run `claude mcp list`.
- **"No project specified"** → set `contextGraph: <id>` in `.dkg/config.yaml`, or pass `projectId` on each tool call, or export `DKG_PROJECT`.
- **HTTP 401 from MCP tools** → token mismatch. `dkg auth show` returns the expected value; confirm it matches `~/.dkg/auth.token`. On CI / containers / proxied environments where `dkg init` can't run, the env-var fallbacks are `DKG_API` (daemon URL, default `http://localhost:9200`), `DKG_TOKEN` (bearer), `DKG_PROJECT` (default context graph), `DKG_AGENT_URI` (operator agent URI). A stale exported `DKG_PROJECT` from a prior session can silently mis-route writes — unset it if you switch projects.
- **HTTP 404 on `/api/context-graph/list`** → you're on an older daemon; the client automatically falls back to the legacy endpoint.
- **`TimeoutError` from a tool on a slow node** → reads wait 30 s (the context-graph and sub-graph lists 60 s) and writes 240 s. Raise them with `DKG_API_READ_TIMEOUT_MS` / `DKG_API_LONG_TIMEOUT_MS` (milliseconds) in the MCP client's `env` block; see [Client request timeouts](../../docs/references/cli.md#client-request-timeouts).
- **`tools/list` is missing tools after `dkg mcp setup`** → the client's MCP config still points at a prior install. Re-run `dkg mcp setup --force` to refresh stale entries.
- **Daemon unreachable** → `dkg status`; if it errors, `dkg logs` and `cat ~/.dkg/daemon.log`. Stale pid → `cat ~/.dkg/daemon.pid` and kill it, then `dkg start` again.
- **Port 9200 already in use** → another node is running. `dkg stop` once, or override via `dkg init` and pick a different API port.
- **WSL2: daemon dies when the terminal closes** → wrap in `tmux` or install as a systemd user service. See the [WSL2 section in JOIN_TESTNET.md](../../docs/archive/internal/setup/JOIN_TESTNET.md) for the systemd unit file.
- **WSL2: Windows-side MCP clients (Claude Desktop, Cursor, VSCode + Copilot, Cline, Windsurf)** → run `dkg mcp setup` inside the distribution that owns the node. Windows entries use an absolute `wsl.exe`, pin `WSL_DISTRO_NAME` and the current Linux user, and pass the resolved Linux `DKG_HOME` explicitly through `/usr/bin/env`. Linux-side entries keep the direct Node command. Re-running setup refreshes old Linux-path Windows entries and recognizes the wrapper on subsequent runs. `--print-only` still emits the native entry for manual use; automatic client discovery chooses the wrapper. If Windows is installed outside `C:\Windows`, set `SystemRoot` to its absolute Windows directory before setup. A physical config shared by both Linux and Windows clients must be split because it cannot hold both launch commands. See Microsoft's [WSL command reference](https://learn.microsoft.com/en-us/windows/wsl/basic-commands).
- **WSL launch smoke test (contributors)** → after setup, run `node scripts/test-mcp-wsl-launch.mjs /mnt/c/Users/<user>/.cursor/mcp.json 'C:\Program Files\nodejs\node.exe'` from the repository inside real WSL. Set `DKG_PROJECT` in that Windows client entry, rerun setup to persist its `WSLENV` forwarding, and supply the installed Windows Node executable. The smoke starts a real Windows Node client that applies the saved `env`, launches the registered `wsl.exe`, and requires a production MCP initialize/tools-list exchange plus the exact project in server diagnostics. JSONC and both `mcpServers`/`servers` config containers are supported. The mandatory Windows CI fixture runs this same contributor command. Unit tests cover persisted entries, classifier stability and literal env/argument handling; this smoke is the separate platform check.

## Package layout

| File | Purpose |
|---|---|
| `src/index.ts` | Stdio MCP server entrypoint. Boots `McpServer` and registers the 33 tools. |
| `src/tools.ts` | Read tools (`dkg_list_context_graphs`, `dkg_sub_graph_list`, `dkg_query`, `dkg_get_entity`, `dkg_get_entity_sources`, `dkg_list_activity`, `dkg_get_agent`). |
| `src/tools/query-catalog.ts` | Versioned query-catalog list/run/save MCP facade shared with the CLI and Node UI contract. |
| `src/tools/assertions.ts` | Knowledge-asset lifecycle (`dkg_knowledge_asset_*` × 13: create/write/finalize/share/publish/pull_from/discard/query/history/import_file + import_artifact_resolve/read_markdown + semantic_enrichment_write). |
| `src/tools/health.ts` | `dkg_status`, `dkg_peer_info`, `dkg_wallet_balances`. |
| `src/tools/memory-search.ts` | `dkg_memory_search` with WM/SWM/VM fan-out and trust-weighted ranking. |
| `src/tools/setup.ts` | `dkg_context_graph_create`, `dkg_context_graph_register`, `dkg_subscribe`, `dkg_sub_graph_create`. |
| `src/tools/chat.ts` | `dkg_send_message`, `dkg_check_inbox`. |
| `src/client.ts` | `DkgClient` HTTP wrapper. Re-exported as `@origintrail-official/dkg-mcp/client`. |
| `src/manifest/{publish,fetch,install}.ts` | Project manifest publish/install pipeline. Re-exported as `@origintrail-official/dkg-mcp/manifest/*` and consumed by the umbrella CLI's daemon routes. |
| `hooks/capture-chat.mjs` | Cursor/Claude Code chat-turn capture hook (above). |
| `schema/dev-context-graph.ttl` | The canonical dev-coordination ontology (devgraph namespace). |

## Historical recovery

Ten V9-era and coding-project tools were dropped from the V10 surface during consolidation. The annotated git tag `pre-v10-tool-drop` preserves them — recover any individual handler with `git show pre-v10-tool-drop:packages/mcp-dkg/src/tools/<file>`.

### Large tool responses

The stdio server limits each serialized JSON-RPC response to 8 MiB, below the MCP SDK client's default 10 MiB receive buffer. JSON escaping can make an artifact response larger than its original file. An oversized result returns an error without closing the session: narrow/paginate a query, or retrieve large artifacts through the daemon HTTP API. Markdown reads return the whole file; `maxBytes` is an acceptance cap, so lowering it returns HTTP 413 rather than a smaller result. For partial artifact retrieval outside MCP, use the daemon `/api/knowledge-assets/import-artifact/read` endpoint with `offset` and `maxBytes`. The daemon's 5 MiB artifact-read maximum is a source-byte limit, not a guarantee that the fully formatted result fits over MCP.

### Relocated Claude Desktop data on Windows

Setup also detects `%LOCALAPPDATA%\Claude-Data\claude_*\claude_desktop_config.json`, including Windows-side profiles from WSL. With several existing configs, it selects the most recently modified one; check the displayed path with `--dry-run`. Uninstall inspects all supported profiles to remove older DKG registrations too. For a custom location, use Claude Desktop **Settings → Developer → Edit Config** and the entry from `dkg mcp setup --print-only`; preserve `env.DKG_HOME` and restart the client.

### Sub-graph query and recall scope

`dkg_query` supports a sub-graph together with any memory view. Use `sub_graph_name` in Hermes/OpenClaw or `subGraphName` in MCP. Exact assertion selectors require the working-memory view; exact verified-graph selectors require verifiable-memory. Omitting the WM owner keeps the daemon identity default, and explicit owners remain subject to daemon authorization.

Memory search accepts the same sub-graph option only with a project distinct from `agent-context`. It scopes the three project layers while leaving the three agent-context layers unchanged. Names must be non-empty, non-reserved flat names. A failed scoped search never falls back to an unscoped cache.
