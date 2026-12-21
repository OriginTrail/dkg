# Search the DKG marketplace with SPARQL

Find a service that extracts **line items from Serbian invoices**, compare two
rankings, then explicitly send a sample invoice to the winning seller. The
walkthrough runs on a local Hardhat EVM chain with five DKG daemons and local
test TRAC. It implements a subset of the [Graph Computer invocation proposal](https://github.com/OriginTrail/dkgv10-spec/pull/215)
and the [marketplace search proposal](https://github.com/OriginTrail/dkgv10-spec/pull/214).

| Node | Role | What it does |
| --- | --- | --- |
| 1 | Core seller | BM25 over the marketplace catalog |
| 2 | Core seller | Exact cosine similarity over TF-IDF vectors |
| 3 | Core seller | Extract Serbian invoice items or a supplier name |
| 4 | Core seller | Read a stated total in RSD or process an English invoice |
| 5 | Edge buyer | Discover providers, buy calls, check receipts and replay results |

The program running beside the Edge node coordinates the search. It fetches its
source from Working Memory through the Graph Computer SDK. The four Core
nodes run approved Graph Computer programs in their own daemons. The buyer
uses the existing marketplace gateway, seller transport and settlement contracts.

## Start a fresh local network

Use a clean checkout with Node 26 (tested with 26.15.1), pnpm 10.28.1, a native
`better-sqlite3` build for that Node version, and the [Rust toolchain](../../rust/rust-toolchain.toml)
for the semantic runtime. The Wasm build requires `wasm-bindgen-cli` 0.2.127.
Keep the same Node version for installation, build, setup and execution.
Run these commands at the repository root.

```sh
pnpm install --frozen-lockfile
pnpm --filter @origintrail-official/dkg run build:prerequisites
pnpm exec tsc -b packages/graph-computer packages/random-sampling packages/agent packages/epcis packages/node-store packages/node-ui
DKG_SEMANTIC_RUNTIME_WASM=required pnpm --filter @origintrail-official/dkg-semantic-runtime run build
pnpm --filter @origintrail-official/dkg run build:prepared

pnpm --filter @devnet/marketplace-search devnet:start
pnpm --filter @devnet/marketplace-search run setup
pnpm --filter @devnet/marketplace-search devnet:status
```

[The launcher](local/network.sh) uses the repository’s [devnet](../../scripts/devnet.sh)
with four Core nodes, one Edge and a persistent managed Oxigraph server per
node. The opt-in `DEVNET_MANAGED_OXIGRAPH_ONLY=1` mode keeps program and
asset data through seller restarts. Defaults are Hardhat `127.0.0.1:28545`
(chain 31337), node APIs `29201–29205`, libp2p `30101–30105` and managed
stores `27901–27905`. Start checks for occupied ports and conflicting local
deployment files. Use a dedicated checkout for this network.

`setup` registers the marketplace graph, subscribes all five peers, uploads
and approves seller programs, publishes knowledge assets, checks the buyer’s
view of both providers, and funds one subscription. It verifies the same
deployment on a second run. A changed program, snapshot, or epoch can require
new registrations and a new subscription.

**Keep `devnet/marketplace-search/.devnet` private.** It holds local credentials,
node state, the Hardhat log and the buyer journal. Share only the per-run
report and the sample inputs. The walkthrough uses disposable local identities.

## Run the recorded scenario

```sh
pnpm --filter @devnet/marketplace-search demo
```

Each run creates one fresh search ID, runs the two paid search programs, checks
replay and conflict handling, then buys one execution of the selected document
service. The invoice is the [small pipe-delimited text sample](local/invoice.txt).
The seller computes two lines, `2 × 1,200` and `1 × 500`. The buyer independently
checks the printed total of **2,900 RSD**. This sample parser accepts structured
text. It does not perform OCR.

For the interactive walkthrough, run `pnpm --filter @devnet/marketplace-search demo --interactive`.
Enter `invoice` first, then use the commands shown at the bottom of each screen.

```text
invoice → network → offers → query → search → rank → retry → run 1 → settle → verify
```

The first stages send only the search description and filters. `run 1` sends
the sample to the selected seller. It checks the exact signed offer, source,
operation, price and input first. It refuses to send the invoice to a different
program that happens to win.

### Submit just a SELECT

```sh
pnpm --filter @devnet/marketplace-search run query search.rq
pnpm --filter @devnet/marketplace-search run query local/total.rq
pnpm --filter @devnet/marketplace-search run settle
```

The [first SELECT](search.rq) ranks `Serbian invoice line items` first. The
[second SELECT](local/total.rq) asks for the stated total and returns one row
for `Invoice total in RSD`. Neither SELECT sends the invoice. Use an absolute
path for a file outside the package. Each example has its own `gc:invocationId`.
Use a new UUID when changing the query. The same ID and exact query return the
completed execution. Reusing an ID with different input fails. A fresh ID
runs the search again. There is no cross-request result cache.

`query` leaves receipt submission to the sellers. `settle` flushes pending
receipts on this isolated network. Run it after standalone queries and before
a walkthrough, so the three recorded calls have separate settlement groups.
Keep other clients idle during the walkthrough to preserve per-run counts.

## What the query invokes

The [buyer-side SPARQL bridge](query.ts) recognizes one top-level
`SERVICE <urn:dkg:invoke>` in a SELECT. The service name is fixed. The subject
inside the block identifies a registered operation. [invocation.ttl](invocation.ttl)
maps named inputs and typed outputs for that operation. The parser validates
the query before dispatch, then materializes returned RDF terms in a VALUES
table for projection, ordering and limiting. General federation, joins, nested
SERVICE, unregistered operations and caller-supplied policies are outside this
prototype. The stock daemon `/api/query` handles saved graph reads. The buyer
bridge handles the invocation extension.

1. [The ontology](local/capabilities.ttl) describes a skill independently of
   its implementation and seller offer. A [published projection](local/knowledge.ts)
   links these records. A broader task such as document processing matches
   its narrower invoice task. Language is an explicit capability, independent
   of the language of the label.
2. [Setup](local/providers.ts) reads the public graph through the Edge and
   each search provider. It verifies that all three reconstruct the same
   snapshot. It builds one immutable index per search seller and bundles it
   with that seller’s [retrieval program](local/retrieval.ts). This devnet
   uses a fixed corpus. It has no continuous distributed indexing worker.
3. The [Wasm coordinator](programs/coordinator.ts) invokes the pinned
   [discovery SELECT](discover.rq), then dispatches two bounded marketplace
   calls. The [buyer host](local/coordinator.ts) checks registrations, source,
   snapshot, Core membership, signed offers and prices. A graph description
   alone grants no spending authority. Buyer tool permissions are local to
   the prototype. Seller approvals use the node’s Graph Computer API.
4. BM25 and TF-IDF cosine apply hard filters before top-k. The vector baseline
   uses the local vocabulary and Float32 weights. [Reciprocal Rank Fusion](programs/rrf.ts)
   adds `weight / (60 + rank)` from each ranking. A double first place scores
   `2 / 61 ≈ 0.032787`. The buyer rechecks active offers before returning rows.

## Check the cost against the chain

Setup funds **0.6 local test TRAC** across six budgets of 0.1 each. A complete
walkthrough consumes **0.003 test TRAC** in service value, made up of two
search calls and one extraction at 0.001 each. A standalone fresh search
consumes 0.002. These amounts exclude local gas. No public chain is involved.

`demo` writes `.devnet/runs/<invocation-id>.json`. The [audit command](local/audit.ts)
can recheck a saved report without invoking a program or spending more.
It needs the original live Hardhat chain and local journals.

```sh
pnpm --filter @devnet/marketplace-search run audit /absolute/path/to/report.json
```

The [proof checks](local/proof.ts) compare buyer request and receipt digests,
seller execution IDs and completion status, the funded budget, mined transaction
status, each `ReceiptsLanded` group digest and buyer reconciliation. Batches
containing unrelated receipts cannot pass the walkthrough’s single-item check.
The journal records incomplete invocations for reconciliation and blocks blind
retries after an uncertain dispatch. It cannot automatically resume such calls.

## Stop or test

```sh
pnpm --filter @devnet/marketplace-search devnet:stop
pnpm --filter @devnet/marketplace-search typecheck
pnpm --filter @devnet/marketplace-search test
```

Hardhat state is ephemeral. Stopping it ends the live verification window.
For a new chain, stop the old devnet and move its private `.devnet` directory
outside the checkout before starting again. Preserve any reports you need.

The separate `demo:offline` command and the offline regression harness use
`MockChainAdapter`, synthetic funding and in-process transport to test partial
results, unavailable snapshots, membership loss and replay. The five-node
`demo`, `query`, `settle` and `audit` paths use the local EVM and node APIs.
The offline harness also supports `--catalog`, `--query` and `--output-parent`.
