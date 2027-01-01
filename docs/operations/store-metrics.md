# Store counts in `GET /api/metrics`

With Blazegraph, a SPARQL HTTP endpoint or a managed Oxigraph server, the response keeps `total_triples`, `total_kcs`, `total_kas`, `confirmed_kcs` and `tentative_kcs` as `null`. Treat these values as unavailable. A zero would mean the store was counted and found empty. Polling metrics does not trigger a full scan on those servers.

Embedded stores can detect writes during a store-wide read. They reconcile the five counts together at most once every five minutes while metrics are requested. The collector caches a response for 30 seconds. If the store is unavailable, these counts can also be `null`.
