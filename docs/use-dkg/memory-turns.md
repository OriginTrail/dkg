# Recording conversation turns

`POST /api/memory/turn` records a named Knowledge Asset draft in Working Memory.
Omit `layer` or set it to `"wm"`. Other layers return HTTP 400 before any file or
asset write. The route does not finalize, share or publish a turn automatically.

```json
{
  "contextGraphId": "my-graph",
  "subGraphName": "notes",
  "sessionUri": "urn:conversation:example",
  "turnId": "turn-1",
  "markdown": "# Conversation\nA fact to remember.",
  "layer": "wm"
}
```

Only `contextGraphId` and nonempty `markdown` are required. `sessionUri`, when
provided, must be a safe IRI. An omitted `turnId` creates a new turn identity;
a supplied nonempty ID is trimmed and binds the name together with the graph,
subgraph, session, content hash and authenticated agent. An agent token writes
into that agent's WM lane, including when a subgraph is specified.

The response includes `assertionName`, `turnUri`, `fileHash`, `graph`, `layer`,
triple counts and an optional `embeddingId`. Structural extraction is required;
semantic extraction and embedding are best-effort. Ingestion failure can leave
already-written file content or a created draft; the response does not claim
an atomic transaction across the file, RDF and vector stores.

To distribute a turn, use the returned `assertionName` with the
[named Knowledge Asset lifecycle](knowledge-asset-lifecycle.md): finalize WM,
share to SWM, and publish to VM when wanted. Use the same graph, subgraph and
agent identity. No loose shared-memory write endpoint is needed.

[Memory search](memory-search.md) searches WM, SWM and VM by default, or the
requested `memoryLayers`. A newly ingested turn is in the authenticated agent's
WM and is not made visible in SWM or VM by ingestion alone. Search still applies
the selected layer's read authority and agent isolation rules.
