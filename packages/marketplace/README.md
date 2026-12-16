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
Leave room for both in the limit and the subscription budget. The seller
uses `usage.output_tokens` once, including its reasoning component.

A seller keeps encrypted reasoning items for tool turns in memory, up to
128 entries or 4 MiB per connector. Replay requires the same subscription
and message history. After a restart, eviction, or a change of seller, the
buyer can continue with the visible conversation alone.
