# DKG RDF utilities

Dependency-free RDF serialization and SPARQL lexical helpers shared by DKG
packages that must not depend on the full DKG core runtime.

## Cross-runtime object normalization

The URI/prefix classification and literal escape policy is owned by
`scripts/generate-object-normalization.mjs`. Run it after changing the contract;
it emits this package's TypeScript implementation and the Hermes Python helper.
The build and generation test reject stale output. Keep the independent MCP and
Hermes golden tests green: already-formed RDF terms, whitespace, Unicode and
ASCII control escaping are part of the existing wire contract. Adapter-specific
input validation and JavaScript/Python value coercion remain at their adapters.
