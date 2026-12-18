---
status: current
version: v10
audience: human+agent
doc_type: how-to
---

# Run a Graph Computer Program

A Graph Computer Program is a versioned Knowledge Asset that a node can execute. The owner or operator approves a specific version for specific callers. A successful run returns an execution ID and a receipt.

This developer preview uses the TypeScript example in the node UI. It doubles three numbers, adds them, and returns **12**. You can check the result without giving the Program access to tools, other Programs, or paid services.

## Prepare a test project

Use a test node you control and a [Context Graph](../how-dkg-works/context-graphs.md) where you can save and approve Programs. The [Atlas quickstart](../getting-started/quickstart.md) creates a suitable project when you own the graph.

The executor needs Node.js 26 with WebAssembly JSPI. Use a [supported patch release](../use-dkg/updates-and-rollback.md#nodejs-security-releases) on that line. Check the running daemon with `dkg status`. The TypeScript SDK can run on a different machine.

On a fresh test node the runtime is off by default. To enable it, set `semanticRuntime.enabled` to `true` in the node's existing `config.json` and restart the node. Preserve its other settings. An explicit `false` disables execution.

### Choose a local agent

Sign in as the node operator for this exercise. The editor needs an agent whose signing key the node holds. An operator can select any such local agent. An agent-scoped session can use only its own identity. The selected agent still needs access to the project.

If the list is empty, the operator can register a test agent with an [authenticated request](../references/api.md#browser-access-and-authentication) to `POST /api/agent/register` on the local node. Send `{"name":"Atlas demo"}` as JSON. This creates a custodial agent. The response includes a private key and an access token. Keep them out of logs and chat. Reopen the editor to refresh the list.

## Save and review the example

1. Open the project in the node UI and select **Program**. Select a local agent with access to the project.
2. Give the Program a new name. Check that the starter code doubles each value with `map` and sums the results with `reduce`. Leave the requested tools and child Programs empty.
3. Select **Save new version**. Wait for **Source saved**. The node seals the source in Working Memory. **Run Program** should still be disabled.
4. Choose the same project as the operation graph. Limit allowed callers to the selected agent's address. Check the execution limits and select **Check approval**.
5. Review the permissions and select **Approve Program**. Approval requires the graph owner or node operator and compiles the saved version. If you see **Replace approval**, stop and check the operation identifier. Use a new operation for this exercise.

## Check the result

Under **Arguments (JSON array)**, enter `[[1, 2, 3]]` and select **Run Program**. The outer array holds one argument, the list of numbers. The result should be `12`, the sum of 2, 4, and 6. Check for a successful trace, no tool or child calls, and confirmation that the result was stored. Copy the ID under **Advanced · execution ID**.

To check the saved receipt, select **Retry same invocation** in the same tab with the original arguments and approval. The execution ID comes from the invocation ID, and this Program always returns `12`, so matching values don't show that the node returned the saved receipt. Compare the traces as well. A saved receipt keeps the first run's start time and duration, while a second run records its own. The trace panel shows the duration. The start time is `trace.startedAt` in the invocation response, which you can read in the browser's network panel or from the SDK's `Execution.trace`. A different start time means the Program ran again. The [10.2.1 browser check](../references/release-validation-10-2-1.md#graph-computer) recovered the same receipt even when the resource view had no details.

Use that same retry after a lost response. **New execution** allocates a different ID and can repeat effects. Changing the arguments or approval requires a new execution.

## Return to a Program

Open the saved Knowledge Asset and select **Edit TypeScript Program**. Saving a revision preserves the earlier source and records its origin. Use **Add child Program** only for operations already approved on this node. Approval pins their binding digests.

Browser drafts are unencrypted and local to the browser, node origin, agent, graph and Program. **Discard draft** removes only the browser copy. The tab also keeps the submitted arguments for retry. Review the active permissions on the node before replacing an approval.

For an application, install the [Graph Computer SDK](https://www.npmjs.com/package/@origintrail-official/dkg-graph-computer) and follow the [signing and invocation examples](https://github.com/OriginTrail/dkg/blob/main/packages/graph-computer/README.md). See [feature availability](../references/availability.md) for the scope of the release review.
