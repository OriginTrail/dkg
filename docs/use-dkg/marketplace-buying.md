---
status: current
version: v10
audience: human+agent
doc_type: how-to
description: "Buy AI model inference through the NeuroSymbolic Marketplace on your DKG node: networks, spending plans, price caps and automatic top-ups."
---

# Paying for Marketplace Services

First [check the Marketplace on your node](marketplace.md).

A node with `marketplace.enabled` buys marketplace services for its agents from a standing plan: each service, its monthly amount, the most it pays per unit, and where the TRAC comes from, the buyer wallet or a Conviction Account that granted it. An epoch is 30 days on mainnet and 1 day on testnet.

## Availability by network

The marketplace is off by default. A node opts in with `marketplace.enabled: true` in `config.json`. See [Updating from 10.0.27](updates-and-rollback.md#updating-from-10027) for the buyer and seller settings.

| Network | Contracts | Default Marketplace Context Graph |
| --- | --- | --- |
| Base Sepolia (testnet) | Deployed, since 10.1.0 | `testnet-marketplace` |
| Base (mainnet) | Deployed | `mainnet-base-marketplace`, since 10.2.2 |
| Gnosis (mainnet) | Deployed | `mainnet-gnosis-marketplace`, in releases after 10.2.8. On 10.2.8 and earlier, set `marketplace.contextGraphId` to it yourself |

Contracts being deployed doesn't mean that a seller is offering the service you want. Check the current offers on the node UI's Marketplace pages before you save a plan.

## Chat input and output

Use text messages and supported function calls with the chat endpoint. A
larger context allows longer text. It does not enable image, video or audio
processing. The gateway rejects explicit media output modalities and common
media attachment fields with HTTP 400 before submitting a paid call. Plain
text containing a link is still text. Do not send private file links or
encoded media in a prompt.

## Streaming chat clients

Clients can set `"stream": true` on `POST /api/marketplace/v1/chat/completions`.
The gateway waits for the paid answer, then sends one server-sent event with
the complete text or indexed tool calls, a finish event, a usage event with
the marketplace receipt details, and `[DONE]`. Allow enough time for the full
answer before the first byte. The seller does not send individual tokens.
Charges are the same as for a plain call. Refusals keep their HTTP status
and JSON body.

A request that leaves out `stream`, or sets it to `null` or `false`, gets one
JSON answer. Any other value that isn't a boolean is refused with HTTP 400.

## Large calls

A call's JSON body can always be about 500 KB, with up to 256 messages. A seller can take larger calls for a model whose context holds more: up to 5 MB and 4,096 messages. Both the buyer's and the seller's node need 10.2.9 or later.

- **What a model takes.** `GET /api/marketplace/v1/models` shows `max_request_bytes` for each model you have a budget for, and `context_length` when a seller states the model's context. The catalog shows `maxRequestBytes` for each seller your node has asked. Your node picks a seller that takes the call's size. If none does, it answers HTTP 413 `request_too_large` with the largest `max_request_bytes`, and nothing is paid. A call can fit that size and still have more tokens than the model takes: your node then answers HTTP 413 `request_too_large` too, with `context_length` when the seller states it, so shorten the conversation or lower `max_tokens`.
- **Allow five minutes.** A large call can take up to 270 seconds, and the whole answer has to be ready within that time. Set your client's timeout to at least 300 seconds. The DKG CLI and MCP server wait 240 seconds by default: set `DKG_API_LONG_TIMEOUT_MS=280000` where they run. The OpenClaw and Hermes tools always wait 240 seconds, so send your largest calls to the API directly. For long outputs, choose a smaller `max_tokens` or a smaller call.
- **One at a time.** Your node asks the seller for a place before it signs a large call. While the call runs, other calls for the same model wait, and from the fifth waiting call they get HTTP 429, as for any slow call. Calls for your other models go to another seller, or wait too. If the seller or your node has no room, you get HTTP 503 `large_calls_busy` with `Retry-After`, and nothing is paid. Near the end of an epoch, large calls stop about five minutes before other calls do.

### Budget for large calls

A call sets aside the most it could cost until its answer arrives. Then you pay only for the tokens the model counted.

- **How much a large call sets aside.** One token for each byte of the call, up to the model's context plus 5% (never less than 524,288 tokens), plus `max_tokens`. For a model with a context of 1 million tokens, that is up to 1,050,000 tokens plus `max_tokens`, at the seller's price. A call of 500 KB sets aside about half of that.
- **A refused call keeps its amount set aside until a later call takes its place.** This applies when the model's provider refused the call or failed, when the request was not acceptable (too long, for example), or when the seller counted too little budget left. The seller is not paid for the refused call. The next call for that model to the same seller with the same access key uses the same set-aside amount, and only what it needs beyond that is added. When that next call has been answered and settled on the chain, which sellers do about every two hours, the whole amount is free again. After a refusal, your node tries other sellers first for about ten minutes, so when a model has several sellers, the amount can stay set aside longer.
- **Other failed calls keep their amount longer.** This applies when no answer arrives, and when the seller was busy, had just changed its price or was about to stop for the epoch. The amount then stays set aside until the call is settled or the epoch ends. The same goes for a refused call when no later call goes to that seller with that access key, and for calls to call services. Unused budget is not refunded, so what is still set aside when the epoch ends is gone. After eight failed calls in an epoch, refused ones included, but not those with more tokens than the model takes, your node leaves that seller out for the rest of the epoch, and what is still set aside there stays so until the epoch ends.
- **Automatic top-ups count it.** They see the amount set aside as spent, and they want room for one more call of that size. With the default limit, one large call that sets aside 1 million tokens can make the node add a budget of 2 million tokens a second time at once. A budget of 5 million tokens gets no top-up from it. The top-ups never go past `topUpLimit`, and `0` turns them off.
- **How much budget to have.** Give the service at least five times what one of its large calls sets aside: about 5 million tokens for a model with a context of 1 million.
- **Dense text needs care.** Numbers, code and some languages use more tokens per byte than English. A call can fit the size and still be too long for the model. The backend then refuses it, and the amount stays set aside until a later call has taken its place. Leave a margin when you don't know how many tokens your text has.

## How the node pays

- **Up front, for each epoch.** The plan pays each service's monthly amount for the next epoch, shortly before that epoch begins. A plan saved with `dkg marketplace plan set` starts with the next epoch, unless you name a later one with `--from`. `dkg marketplace plan schedule` lists the payments to come.
- **Unused budget is not refunded.** What a budget has left when its epoch ends is gone. Set each service's amount to what a normal month needs, not to the most a month could ever need.
- **Pay as you go when a month needs more.** When a service spends faster than its amount allows, the node tops up its budget before it runs out, so its calls go on to the end of the epoch.

## Add services to the running epoch

`dkg marketplace plan set <plan file> --add-now <services file> --key <text>` adds services to the subscription you already have for the running epoch. The node pays for them **at once**, before it saves the plan.

You need that subscription first. Check it with `dkg marketplace subscriptions --epoch current`. Without one, the command answers `404 SubscriptionNotFound`: nothing is paid, and the plan isn't saved either. In that case, save the plan without `--add-now`. To pay for the running epoch as well, use `dkg marketplace fund <file>`, which is a payment of its own. `dkg marketplace dry-run <file>` shows its cost first.

If the command answers `PlanNotSaved`, or you got no answer, the payment may have gone through:

1. Run `dkg marketplace subscriptions --epoch current` and look for the added service and its budget. If the answer named a transaction, check it on the chain.
2. In the **same epoch**, you can repeat the exact command with the same files, options and `--key`. The node pays at most once for a key. A new key can pay again.
3. If a new epoch has started, don't repeat the command: it would now add to the new epoch. Look at the earlier one with `dkg marketplace subscriptions --epoch <number>`, then decide what to buy.

## Automatic top-ups

- **When.** A service is topped up when what is left of its budget would last less than about a thirtieth of the epoch at its current rate, or would not fit its largest call. That is about a day on mainnet and about 48 minutes on testnet, and never less than 15 minutes. The rate is the higher of the epoch's so far and the last stretch's, so a sudden burst is seen at once.
- **How much.** Enough for the rest of the epoch at that rate, plus that margin. It is never less than a tenth of the service's own amount, unless the rest of the epoch would not use that much at its rate. Services that are close to running out join the same transaction.
- **Paid from a Conviction Account.** Sellers take a subscription's calls only until the grant it was paid under ends. So for such a subscription, the rest of the epoch ends when its grant does: no top-up pays for time after that, and none is sent in the grant's last 15 minutes.
- **Up to a limit.** The plan's `topUpLimit` is the most the top-ups add to each service in one epoch, as a multiple of its own amount (what the budget held before the first top-up). It has at most four decimals, such as `0.5` or `1.25`.
  - The default is `1`: a service can get its amount once more.
  - `0` turns automatic top-ups off. The most is `10`.
  - The limit applies at once, also to the epoch under way, while the plan renews. A plan that stops renewing stops the top-ups too.
  - It covers the running epoch's subscription however it was paid: by the plan, from the node UI, or by an agent's purchase.
- **Same source.** A top-up comes from the same source as its subscription. For a Conviction Account, the grant's limit per epoch and the account's allowance apply, as they do to any payment.

## The price cap

Each budget keeps the price cap it was paid with until its epoch ends, and a top-up repeats it. A higher cap saved in the plan applies from the next epoch. A seller who raises its price above your cap is not used for that service until then.

## When a top-up cannot be made

A top-up can be refused, for example by the account's limits or because the buyer wallet lacks TRAC. Its outcome can also be unknown, for example when the chain's answer is lost. In either case the node raises an alert and sends no other automatic top-up that epoch until the budgets change. That holds even once the cause is fixed, for example when the wallet holds TRAC again, and across a restart. A top-up that surely never left the node, for example because the buyer wallet has no gas, is different: the node raises an alert and tries again at its next run. While top-ups are stopped:

- The service's calls go on until its budget is used up. After that they are refused with HTTP 402 `soft_ceiling` until a top-up or the next epoch's payment.
- A top-up you send by hand, from the node UI or `POST /api/marketplace/subscriptions/{id}/top-up`, changes the budgets, and automatic top-ups go on from there. If a top-up whose outcome was unknown landed after all, the node sees it on chain and carries on by itself. When you call this route yourself, send an `idempotencyKey` with it, and the same one when you repeat the call: without it, a repeat pays again. `dkg marketplace top-up` sends none.
- While the outcome of a top-up is unknown, look for it on the chain before you send another by hand: the first can still arrive, and then both are paid.
- The plan shows the refusal under `topUps`, and no time for the next top-up while one is stopped.

A service you add to a plan that is in force at once is also added to the epoch already paid. If the chain's answer to that payment is lost, the node raises an alert and does not pay again. The service's calls work as soon as the chain shows its budget. If you are sure that it never went through, add the service yourself with a top-up, or wait for the next epoch, which the plan pays in full.

## Setting the limit

In the node UI, the limit sits beside the plan's renewal when you compose or change a plan, and the confirmation says whether the node tops the plan up. On the Plans page, each budget of the running epoch shows its top-ups against its limit and when the next one is expected.

Through the API, save `topUpLimit` beside the plan's other fields, in a plan change from the next epoch (`POST /api/marketplace/plan/changes`), as the node UI does. The plan's other terms start with that epoch, but the limit applies at once, to the running epoch too.

```json
{
  "plan": {
    "services": [
      { "serviceId": "0x…", "serviceClass": "inference", "value": "100000000000000000000", "maxPricePerUnit": "1000000000" }
    ],
    "source": { "kind": "wallet" },
    "renew": true,
    "renewUntilEpoch": 48,
    "topUpLimit": 0.5
  },
  "fromEpoch": 43
}
```

A plan saved without `topUpLimit` gets the default, `1`. Every save of the plan sends the whole plan, so keep the limit in each one: a save without it puts the default back.

`GET /api/marketplace/plan` shows the limit in force (`topUpLimit`). For the running epoch it also shows `topUps`, budget by budget:

- `own` and `toppedUp`: what the budget held of its own, and what top-ups added;
- `limit`: the most top-ups may add;
- `runsOutAt` and `topUpAt`: when it is expected to run out and to be topped up at its current rate (now, if its largest call no longer fits), `null` when it lasts until its calls stop (the epoch's end, or its grant's) or no top-up would come, as while a refusal or an unknown outcome stops them;
- `refusal`: the last top-up's refusal, if it had one.
