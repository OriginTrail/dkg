---
status: current
version: v10
audience: human+agent
doc_type: how-to
description: "Save, approve and run your first Graph Computer Program in the DKG node UI, check its result, and read its saved receipt again."
---

# Run a Graph Computer Program

A Graph Computer Program is a versioned Knowledge Asset that a node can execute. The owner or operator approves a specific version for specific callers. A successful run returns an execution ID and a receipt.

This developer preview uses the TypeScript example in the node UI. It doubles three numbers, adds them, and returns **12**. You can check the result without giving the Program access to tools, other Programs, or paid services.

## Prepare a test project

Use a test node you control and a [Context Graph](../how-dkg-works/context-graphs.md) where you can save and approve Programs. The [Atlas quickstart](../getting-started/quickstart.md) creates a suitable project when you own the graph.

1. **Run the node on Node.js 26.15.0 or a later 26 release.** Programs need it, although the rest of DKG also runs on Node.js 22 and 24. The `Runtime:` line of `dkg status` shows what the running node uses.
2. **Turn Programs on.** They are off until you do. Set `semanticRuntime.enabled` to `true` in the node's `config.json`, keep the other settings, and restart the node.

### Choose a local agent

Sign in to the node UI with the node token from `dkg auth show`. With it you can select any agent whose key the node holds. With an agent's own token you can select only that agent. The agent also needs access to the project.

If the editor lists no agent, register one for this exercise, then reopen the editor:

```sh
curl -X POST http://127.0.0.1:9200/api/agent/register \
  -H "Authorization: Bearer $(dkg auth show)" \
  -H "Content-Type: application/json" \
  -d '{"name":"atlas-demo"}'
```

The node keeps the new agent's key. The answer also shows that private key and an access token, so keep it out of logs and chats.

## Save and review the example

1. Open the project in the node UI and select **Program**. Select a local agent with access to the project.
2. Give the Program a new name. Check that the starter code doubles each value with `map` and sums the results with `reduce`. Leave the requested tools and child Programs empty.
3. Select **Save new version**. Wait for **Source saved**. The node seals the source in Working Memory. **Run Program** should still be disabled.
4. Choose the same project as the operation graph. Limit allowed callers to the selected agent's address. Check the execution limits and select **Check approval**.
5. Review the permissions and select **Approve Program**. Approval requires the graph owner or node operator and compiles the saved version. If you see **Replace approval**, stop and check the operation identifier. Use a new operation for this exercise.

## Check the result

Under **Arguments (JSON array)**, enter `[[1, 2, 3]]` and select **Run Program**. The outer array holds one argument, the list of numbers. The result should be `12`, the sum of 2, 4, and 6. The page says that the result was stored, and the trace shows no tool or child calls. The ID is under **Advanced: execution ID**.

To read the saved receipt, select **Retry same invocation** in the same tab, with the same arguments and approval. The node returns the first run's receipt instead of running the Program again, so the trace shows the same duration. In the HTTP response, `trace.startedAt` is the same too.

Do the same when an answer got lost. **New execution** gets a new ID and runs the Program again, with any effects it has. After you change the arguments or the approval, you need a new execution.

## Return to a Program

Open the saved Knowledge Asset and select **Edit TypeScript Program**. Saving a revision preserves the earlier source and records its origin. Use **Add child Program** only for operations already approved on this node. Approval pins their binding digests.

Browser drafts are unencrypted and local to the browser, node origin, agent, graph and Program. **Discard draft** removes only the browser copy. The tab also keeps the submitted arguments for retry. Review the active permissions on the node before replacing an approval.

For an application, install the [Graph Computer SDK](https://www.npmjs.com/package/@origintrail-official/dkg-graph-computer) and follow the [signing and invocation examples](https://github.com/OriginTrail/dkg/blob/main/packages/graph-computer/README.md). See [feature availability](../references/availability.md) for how this was tested.
