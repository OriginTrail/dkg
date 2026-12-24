# DKG examples

Start with [Atlas](../docs/getting-started/quickstart.md), a fictional project with a database choice and a source. Save the record, then ask your agent in a fresh conversation to recover both. Stop before the optional sharing step to keep the draft on your node.

| What you want to do | Guide | Files |
| --- | --- | --- |
| Save and query the Atlas record | [Quickstart](../docs/getting-started/quickstart.md) | [Turtle data](docs/atlas.ttl) and [query](docs/atlas-query.rq) |
| Read the same evidence from an app | [HTTP walkthrough](../docs/build/http-application.md) | [Node.js client](docs/http-app.mjs) |
| Bring in a small knowledge bundle | [Open Knowledge Format](../docs/build/okf-tutorial.md) | [Atlas bundle](docs/okf-atlas/index.md) |
| Call an n8n workflow from a Program | [Local prototype](n8n-capability/README.md) | [Execution profiles](n8n-capability/DKG-PROFILES.md) |

## Demos with additional setup

The [EPCIS bike demo](demo/epcis-bike/README.md) follows a bicycle through seven assembly stations on a devnet. The [Kafka demo](demo/kafka-streams/README.md) uses two nodes and the Kafka plugin. Check each demo's prerequisites before running it.
