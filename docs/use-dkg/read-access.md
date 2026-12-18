# Check a caller's access to a Context Graph

Use the list for discovery. Its best-effort metadata can omit policy. The owner diagnostic exposes roster information and serves a different purpose. For a read precondition use an agent bearer token on the daemon connected to the intended network. Send the exact graph ID as one URL-encoded path segment to `GET /api/context-graph/{id}/read-access`. Never substitute a label search, a query-string address or an operator token.

```js
const start = performance.now()
const response = await fetch(daemon + '/api/context-graph/' + encodeURIComponent(id) + '/read-access', {
  headers: { Authorization: 'Bearer ' + agentToken },
  signal: AbortSignal.timeout(5500),
})
if (!response.ok) throw new Error('Cannot establish read access')
const answer = await response.json()
if (answer.contextGraphId !== id || answer.callerAgentAddress.toLowerCase() !== caller.toLowerCase()
    || answer.canRead !== true || answer.accessPolicy !== 'private'
    || performance.now() - start >= 5000) throw new Error('Private read precondition failed')
```

- A 200 describes read admission only. Public graphs remain public even if the caller belongs to a roster. Check `authority` and the decimal string `onChainId` if your application requires a specific chain registration. Unregistered sources have a null ID. Share, publish, and private layer reads enforce their own checks.
- With authentication enabled, missing or invalid bearer credentials return 401 before dispatch. Supply a valid agent token. The handler returns 403 for a missing agent identity, a refused caller or a non-system graph with no local holdings. A malformed identifier returns 400.
- A busy daemon can return 503 with `Retry-After` before dispatch. Its response has no `retryable` flag. An authority failure returns 503 with `CONTEXT_GRAPH_READ_AUTHORITY_UNAVAILABLE`, `retryable: true` and `Retry-After`. Withhold gated work on any failure and bound all retries.
- Each request runs at most two live-current read resolutions for the authenticated agent. The native resolver owns registered, accepted RFC-64 and system policy. A legacy grant also needs matching explicit local metadata. A changed registration, source or policy fails closed. Registered reads bypass the bounded roster on both observations. Named subscriptions with pinned slots must still match the slot’s current name commitment. An explicit no-chain daemon can answer from local policy. A configured chain that fails to answer cannot authorize that fallback. For non-system graphs, a local subscription, creation, declaration or stored graph data must establish a local holding. Matching observations cannot exclude an intervening change and reversal. The response is never a lease. Recheck before use and leave enforcement to the operation.
- The endpoint adds no cache. Measure age from the start of your request. The five-second budget covers both observations. Disconnect and deadline signals propagate to reads. An uncooperative dependency may finish later but its result cannot grant access. Typed failures retain the existing sanitized diagnostic categories and operation IDs.

## Local characterization

The loopback route test used a simulated 1,001-row discovery response with no policy on the target and two matching agent-bound lookups on success. In 20 calls per path, discovery had 20 incomplete targets, zero HTTP failures and p50/p95/max of 0.93/2.75/5.60 ms. Exact reads had one injected 503, zero incomplete successes and 0.45/0.75/0.85 ms including that failure. A separate stalled request returned 503 at the five-second deadline. These are fixture measurements, excluding actual store and chain latency. Run the CLI's `context-graph-read-access.test.ts` with the verbose reporter to repeat them.
