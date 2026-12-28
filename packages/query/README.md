# @origintrail-official/dkg-query

SPARQL query engine for DKG V10. Provides contextGraph-scoped querying, Knowledge Asset resolution by UAL, and read-only query validation.

## Features

- **DKGQueryEngine** — execute SPARQL SELECT, CONSTRUCT, ASK, and DESCRIBE queries against local triple stores
- **ContextGraph scoping** — queries are automatically scoped to the correct named graphs for a given contextGraph
- **KA resolution** — resolve a UAL to its constituent triples, metadata, and provenance
- **QueryHandler** — P2P protocol handler for serving remote SPARQL queries from other nodes
- **SPARQL guard** — `validateReadOnlySparql()` ensures incoming queries are read-only (no INSERT, DELETE, LOAD, etc.)

## Usage

```typescript
import { DKGQueryEngine } from '@origintrail-official/dkg-query';

const engine = new DKGQueryEngine(store);

const results = await engine.query(
  'SELECT ?s ?p ?o WHERE { ?s ?p ?o } LIMIT 10',
  { contextGraphId: 'example', view: 'verifiable-memory' },
);

// Inspect allowed named graphs without expanding the selected scope.
const graphResults = await engine.query(
  'SELECT ?g ?s ?p ?o WHERE { GRAPH ?g { ?s ?p ?o } } LIMIT 10',
  { contextGraphId: 'example', view: 'shared-working-memory' },
);
```

contextGraphId and view are authoritative for local queries. A local
`GRAPH ?g` pattern is constrained locally to the graph set resolved from those
fields; it cannot range over another context graph or memory view. Local scoped
queries reject explicit out-of-scope `GRAPH <iri>` targets and `FROM` /
`FROM NAMED` clauses because those would let caller SPARQL redefine the dataset.

On Oxigraph, scoped `GRAPH` blocks preserve the backend's native row counts and
unbound graph variables, including `VALUES`, nested `OPTIONAL`, and subquery
patterns that do not require a triple in the outer graph. Such queries use only
graphs held by the selected view: fixed roots are checked per read, while member
graphs come from the scoped inventory. Missing fixed roots do not become empty
named graphs merely because the route permits them. This behavior applies to
the embedded, worker, and managed HTTP Oxigraph adapters.

Remote raw SPARQL handled by `QueryHandler` remains stricter: `GRAPH`, `FROM`,
and `FROM NAMED` clauses are rejected before execution. Structured remote
lookups such as `ENTITIES_BY_TYPE` and `ENTITY_TRIPLES` continue to build their
own internal graph patterns.

## Shared-memory attribution across subgraphs

For a CG-wide attribution query, omit `view` and send
`{ contextGraphId, includeContextGraphPartitions: true, includeSharedMemoryMeta: true }`.
The opt-in extends `GRAPH ?g` to the root and registered subgraphs' exact
`/_shared_memory_meta` partitions. Known child Context Graphs, unregistered
subgraphs, private graphs, and staging partitions remain excluded. It does not
widen explicit `GRAPH <iri>` targets or an SWM-only `graphSuffix` route.
The default partition policy is unchanged, including existing root metadata
access. Agent/API callers still need CG and SWM read admission.

The same options are accepted by `/api/query`, the CLI API client, and MCP's
`dkg_query` tool. The attribution legend and VM anchor hooks use this server
scope instead of scanning URI prefixes in the browser.

To check the real workflow on an existing local devnet, run from the repository root:

```sh
DKG_DEVNET_API_URL=http://127.0.0.1:9201 \
DKG_DEVNET_AUTH_FILE=.devnet/node1/auth.token \
node scripts/devnet-test-shared-memory-metadata.mjs
```

This creates five agents, a unique public CG with four registered subgraphs,
and a child CG on the local chain. It shares actual KAs, verifies five distinct
contributors while excluding the child, and checks that ordinary query results
remain unchanged. The native CLI integration test runs the same HTTP scenario
against an isolated daemon, Hardhat chain, and Oxigraph worker.

## Correlated EXISTS on Blazegraph

Blazegraph can ignore a comparison with an outer variable inside `EXISTS` or
`NOT EXISTS` when a caller or a graph route puts the pattern in a subquery. For
a store that says it is Blazegraph, the engine therefore adds a one-row `UNDEF`
VALUES declaration to each such EXISTS group just before it sends a caller's
query. This keeps the bindings without copying triples, reading more graphs or
adding result variables.

Only a variable that is bound where the `EXISTS` is tested gets a declaration.
A comparison with any other variable has to fail, and a declaration could make
it match a value from another group. When the engine can't tell, or when the
comparison is in a `MINUS` or a subquery inside the `EXISTS`, it adds none and
Blazegraph answers as it does without this step.

An `EXISTS` nested in another one gets an outer variable only when the one
around it mentions that variable too. So the group that tests the nested
`EXISTS` also declares what is needed there, at every level in between, if the
variable is bound in every solution outside. The same goes for an outer variable
that a `BIND` inside the `EXISTS` reads. A group in an `OPTIONAL`, a `MINUS` or a
subquery gets no such declaration.

A query gets all of these declarations or none, because a test that sees only
some of its variables can turn a right answer into a wrong one. It gets none when
a needed variable can be unbound outside, comes from `VALUES` or `BIND`, or is
needed in an `OPTIONAL`, a `MINUS` or a subquery. The same holds when deep nesting
would add more than 64 KiB of variable names. The comparisons described first
keep their declarations either way.

The engine goes by the last place outside that binds the variable. If a triple
always binds it, but a later `OPTIONAL`, `UNION`, subquery or `VALUES` mentions
it again, the query gets none of these declarations either.

Every other store gets the query as it is, because only Blazegraph needs the
declarations. The engine does not know what runs behind a SPARQL endpoint
configured as `sparql-http`, so it leaves those queries alone too. A Blazegraph
configured that way does not get the fix.

The live Blazegraph CI lane covers both generated and caller subqueries,
including ambiguous relationships, nested negation, unbound comparisons and
out-of-scope data. Run that regression with `BLAZEGRAPH_TEST_URL` set:

```sh
DKG_REQUIRE_BLAZEGRAPH=1 pnpm --filter @origintrail-official/dkg-query exec vitest run test/graph-set-dedup-backend.test.ts
```

## Internal Dependencies

- `@origintrail-official/dkg-core` — configuration, logging, protocol streams
- `@origintrail-official/dkg-storage` — triple store access for query execution
