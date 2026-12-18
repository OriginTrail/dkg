---
status: current
version: v10
audience: human+agent
doc_type: how-to
---

# Run a Graph Computer Program

A Graph Computer Program is a versioned Knowledge Asset that a node can execute. The owner or operator approves a specific version for specific callers. The node records a receipt for each execution.

This developer preview uses the TypeScript example in the node UI. It doubles three numbers, adds them, and returns **12**. You can check the result without giving the Program access to tools, other Programs, or paid services.

## Prepare a test project

Use a test node you control and a [Context Graph](../how-dkg-works/context-graphs.md) where you can save and approve Programs. The [Atlas quickstart](../getting-started/quickstart.md) creates a suitable project when you own the graph.

The executor needs Node.js 26 with WebAssembly JSPI. Use a [supported patch release](../use-dkg/updates-and-rollback.md#nodejs-security-releases) on that line. Check the running daemon with `dkg status`. The TypeScript SDK can run on a different machine.

On a fresh test node the runtime is off by default. To enable it, set `semanticRuntime.enabled` to `true` in the node's existing `config.json` and restart the node. Preserve its other settings. An explicit `false` disables execution.

## Save and review the example

1. Open the project in the node UI and select **Program**. Select a local agent with access to the project.
2. Give the Program a new name. Check that the starter code doubles each value with `map` and sums the results with `reduce`. Leave the requested tools and child Programs empty.
3. Select **Save new version**. The node seals the source in Working Memory. Saving leaves execution disabled until approval.
4. Choose the same project as the operation graph. Limit allowed callers to the selected agent's address. Check the execution limits and select **Check approval**.
5. Review the permissions and select **Approve Program**. If you see **Replace approval**, stop and check the operation identifier. Use a new operation for this exercise.

## Check the result

Under **Arguments (JSON array)**, enter `[[1, 2, 3]]` and select **Run Program**. The outer array holds one argument, the list of numbers. The result should be `12`, the sum of 2, 4, and 6. Keep the execution ID with your result so another reviewer can locate the run.

If the response is lost, use **Retry same invocation** with the original inputs and approval. **New execution** allocates a different ID and can repeat effects.

For an application, install the [Graph Computer SDK](https://www.npmjs.com/package/@origintrail-official/dkg-graph-computer) and follow the [signing and invocation examples](https://github.com/OriginTrail/dkg/blob/main/packages/graph-computer/README.md). See [feature availability](../references/availability.md) for the scope of the release review.
