# Marketplace inference backends

Existing services use Chat Completions. For an OpenAI service that needs
reasoning during tool calls, set the following fields in its
`marketplace.seller.services[].backend`, keeping its model and key settings.

```json
{
  "kind": "openai",
  "baseUrl": "https://api.openai.com/v1",
  "model": "your-model-id",
  "api": "responses",
  "reasoningEffortWithTools": "medium"
}
```

Choose an effort the model supports. A buyer still sends chat messages
and receives the usual text, function calls and token counts. Each request
includes its history and sets `store` to false. The seller sends the call's
output limit as `max_output_tokens`, covering reasoning and visible output.
Leave room for both in the limit and the subscription budget. Responses
needs at least 16 output tokens. A smaller request or a signed cap that
leaves less room after input is refused before dispatch. The seller
uses `usage.output_tokens` once, including its reasoning component.

When a token limit or content filter stops a response, the buyer receives
any available text, the stop reason and the reported usage. The seller
discards every tool call in that response, including earlier complete calls.

The seller requests encrypted reasoning only for calls with tools when
`reasoningEffortWithTools` is set to an effort other than `none`. Otherwise
the service can continue from visible history. The seller keeps up to
128 continuations or 4 MiB per connector in memory. Replay requires the same subscription
and message history. Before dispatch, the seller reserves the larger of the
stored items' byte length and prior output token count, plus template overhead,
from the remaining output allowance. At least half remains for a new answer.
If an item cannot fit, or after a restart, eviction or change of seller,
the buyer can continue with the visible conversation alone. Only reported
usage is charged.

## Calls at once

A seller runs up to four calls of one buyer's subscription at once for each
service, and its quotes say how many. Further calls wait their turn. One that
could be answered only after its buyer has stopped waiting is refused. To change
the number, set `marketplace.seller.parallelCalls`, from 1 to 16.

Some services run fewer:

- One subscription never gets all of a `capacity` of more than 1: with 4 it
  gets at most three, and with 2, one. A call service that states none has a
  `capacity` of 2.
- A service on llama.cpp runs one call at a time for each subscription, as its
  server may have a single slot. To run more, set both
  `marketplace.seller.parallelCalls` and the service's `capacity`, to the
  server's number of slots.

A model's `capacity` is no limit on all buyers together: two of them can run
more calls than it says.

`marketplace.parallelCalls` is the buyer's side: how many of the node's own
calls run at once for each service. See [Paying for Marketplace
Services](../../docs/use-dkg/marketplace-buying.md#several-calls-at-once).
