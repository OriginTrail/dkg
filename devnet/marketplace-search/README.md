# Composable marketplace search prototype

An executable local prototype of [RFC PR #214](https://github.com/OriginTrail/dkgv10-spec/pull/214):
a SPARQL request runs a real Graph Computer TypeScript/Wasm coordinator, discovers
two search providers, calls them through the existing marketplace gateway/seller
implementation, and returns filtered ranked offers with RRF evidence.

Everything here runs locally. `MockChainAdapter` supplies chain state and synthetic
funding. There is no network publication, real spending or production daemon change.

## Run

Use a Node version supported by this checkout and pnpm 10.28.1. From the repository root:

```sh
pnpm install --frozen-lockfile --filter @devnet/marketplace-search...
pnpm exec tsc -b packages/rdf-utils packages/http-utils packages/core packages/chain
pnpm --filter @devnet/marketplace-search demo
```

The demo creates a fresh temporary evidence directory, executes `search.rq`, then
repeats the same request ID. It prints bindings, per-channel call evidence, effect
counts and the directory containing `result.json`, SQLite indexes, execution
records and the existing marketplace buyer/seller journals. Local signing keys
are generated in memory and are not printed. The synthetic chain is not persisted
across independent demo processes.

Provide ordinary RDF and query files without changing the implementation:

```sh
pnpm --filter @devnet/marketplace-search demo --catalog /absolute/catalog.ttl --query /absolute/search.rq
```

`--output-parent /absolute/directory` selects the parent of a new evidence directory.
The supplied catalog uses the same declared projection as `catalog.ttl`: capability
IRIs with labels, descriptions, task concepts, type facets and supported languages.
The harness issues synthetic signed inference offers for those capability IRIs.
Only those verified active offers enter projection; this is not a live VM export.

## What is real, and what is local scaffolding

| Component                | Prototype behavior                                                                                                                      |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------- |
| RDF and SPARQL           | Oxigraph parses the Turtle catalog and executes provider discovery and final SELECT                                                     |
| Ontology projection      | Task ancestry, approved local vocabulary, exact facets, provenance/revision references; labels do not invent language support           |
| BM25                     | Persistent SQLite FTS5; separate FTS table per immutable generation so retained snapshots keep their corpus statistics                  |
| Vector retrieval         | Persistent Float32 TF-IDF vectors and exact cosine ranking; **not a learned semantic embedding model**                                  |
| Graph Computer execution | Existing `TypeScriptProgramHost` compiles exact source bundles and runs coordinator and retrieval Programs in Wasm                      |
| Marketplace              | Existing `Router`, `Buyer`, `Gateway`, `Seller`, signed offers, request/receipt validation and buyer ledger                             |
| Chain and transport      | `MockChainAdapter`, synthetic balances and local in-process encoded transport; two registered Core identities                           |
| Approval/tool dispatch   | Explicit narrow local host bindings; production approval endpoints and new grant kinds are not wired                                    |
| Replay                   | SQLite execution journal returns an identical completed request; conflicting input rejects; interrupted requests require reconciliation |

The vector baseline proves the indexing, revision and tool-composition interfaces.
It is not evidence of neural semantic recall or model quality. A pinned embedding
provider is the next replacement behind that retrieval interface.

## Execution boundaries

The retrieval Program imports `binding.json` from its exact source bundle. The
host supplies the actual index manifest there, so different retrieval manifests
change Program source identity and the signed service identity. The checked-in
`binding.json` is only a typecheck placeholder and is never used for execution.

The coordinator is adapted from the RFC example. Its approved local profile pins
manifest/projection, provider set, saved query and call ceilings. The host checks
those pins before calling the existing gateway. There is one configured seller
per concrete search service; arbitrary replica routing constraints are not yet
implemented in the production router.

The local indexes are immutable and retained until the process closes; there is
no generation GC race. A missing/stale generation is rejected before `runCall`.
Distributed snapshot-bound quotes and leases are still proposed protocol work.
The prototype derives its manifest from a local declared input inventory; it does
not implement distributed KA revision retrieval or a publisher consensus protocol.

The execution journal is separate from, and does not replace, the existing payment
ledger. New request IDs execute new searches: there is no result cache. A request
with an unresolved execution cannot start fresh paid calls on retry. Full durable
GC-effect-to-gateway origin linkage and automatic interrupted-run continuation
remain unimplemented. The prototype stops conservatively on uncertain outcomes.

The SPARQL entry point accepts one sole top-level `SERVICE <urn:dkg:search>` in a
SELECT. It uses the existing lexical/structural preparation and triples-block AST,
serializes a typed VALUES block, and asks Oxigraph to validate the entire resulting
query before invoking the Program. It supports the request filters and result
variables in `search.rq`. General SERVICE, outer joins/filters and grouped queries
are not part of this prototype. No regular-expression query rewriting is used.

## Validation

```sh
pnpm --filter @devnet/marketplace-search typecheck
pnpm --filter @devnet/marketplace-search test
```

Tests cover persistent generations, filters before top-k, stable retained BM25
statistics, task ancestry/language semantics, request replay/conflict/interruption,
SPARQL preflight, actual Wasm/marketplace execution, no cross-request cache,
zero-hit success, partial results, Core membership rejection and no paid dispatch
for unavailable snapshots.
These checks do not prove deployed daemon approval, libp2p transport, real chain
membership, network publication or live settlement.

The validated demo returns `Serbian invoice extraction` for `invoice line items`
with the `document` task ancestor and `sr` language filters. Its RRF score is
`2 / (60 + 1)`, with one contribution from each retrieval channel. The initial
request records one coordinator execution, three tool effects and two marketplace
transmissions; replay preserves those counts. The five tests, typecheck, prerequisite
build and demo passed against base `b5896b053d18971e4b901b497af1878e5e064c6f`.
