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
- A 403 conceals inaccessible or unheld graphs and also covers absent agent identity. A 400 indicates malformed input. A 503 carries `retryable` and a Retry-After header. Withhold gated work on any failure. Bound retries, including transport failures.
- Each request runs at most two live-current read resolutions for the authenticated agent. The native resolver owns registered, accepted RFC-64 and system policy. A legacy grant also needs matching explicit local metadata. A changed registration, source or policy fails closed. Checks inherit the node's authority and metadata freshness. Matching observations cannot exclude an intervening change and reversal. The response is never a lease. Recheck before use and leave enforcement to the operation.
- The endpoint adds no cache. Measure age from the start of your request. The five-second budget covers both observations. Disconnect and deadline signals propagate to reads. An uncooperative dependency may finish later but its result cannot grant access. Typed failures retain the existing sanitized diagnostic categories and operation IDs.

## Local characterization

The loopback route test used a simulated 1,001-row discovery response with no policy on the target and two matching agent-bound lookups on success. In 20 calls per path, discovery had 20 incomplete targets, zero HTTP failures and p50/p95/max of 0.93/2.75/5.60 ms. Exact reads had one injected 503, zero incomplete successes and 0.45/0.75/0.85 ms including that failure. A separate stalled request returned 503 at the five-second deadline. These are fixture measurements, excluding actual store and chain latency. Run the CLI's `context-graph-read-access.test.ts` with the verbose reporter to repeat them.
