# Answers on every kind of store

What a reader gets from a node, asked in the same way on every kind of store:

| Nodes | Store |
| --- | --- |
| 1, 2 | managed Oxigraph server |
| 3, 4 | Blazegraph (needs Docker) |
| 5, 6 | external Oxigraph (needs Docker and its image) |
| one more, added and removed by the suite | embedded store |

1. Node 1 makes a public graph with three published assets, one of them updated, and three that are only shared. Every node has to show exactly these.
2. Every node answers the same questions on five routes: a single pattern, `UNION`, `OPTIONAL`, `FILTER NOT EXISTS`, `COUNT`, `GROUP BY`, `DISTINCT`, `ORDER BY` with `LIMIT` and `OFFSET`. The right rows are calculated from the data in `questions.ts`.
3. On every node a Markdown file with headings is imported and shared. Its sections have to come back, each in the part it belongs to.
4. One node of each kind restarts, and the worker of the Blazegraph node is killed with `kill -9`. From the first answer on, a reader gets the right rows or a 503 with `retryable: true`, and the right rows within five minutes.

What happens to shares that expire is tested by [answers-expired-shares](../answers-expired-shares/README.md), which uses the same nodes, data and questions.

## Run it

```bash
docker pull oxigraph/oxigraph:latest
./scripts/devnet.sh start 6
DKG_REQUIRE_ALL_STORES=1 pnpm test:devnet:answers-on-every-store
```

When the devnet lacks a kind of store, the first test counts as skipped and says `NOT RUN on …`; the others run on the stores that are there. With `DKG_REQUIRE_ALL_STORES=1` it fails. `devnet.sh` does not download the Oxigraph image: without it, nodes 5 and 6 run the managed server.
