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
| Gnosis (mainnet) | Deployed | None: set `marketplace.contextGraphId` yourself |

Contracts being deployed doesn't mean that a seller is offering the service you want. Check the current offers on the node UI's Marketplace pages before you save a plan.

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

## Several calls at once

A node runs up to four calls for one service at the same time. To change that, set `marketplace.parallelCalls` in `config.json`, from 1 to 16, and restart the node.

- **What the seller takes.** A seller's quote says how many calls it runs at once for one buyer, and the node sends no more than that. A seller on an earlier release does not say, so it gets one call at a time, whatever service the call is for. When a seller changes its number, the node learns of it with the next quote, within five minutes.
- **Waiting calls.** Up to five more calls wait for each service. The next one is refused with HTTP 429 `budget_busy` and a `Retry-After` header. Over all services the node takes 16 calls, running or waiting, or twice `parallelCalls` if that is more. Past that it answers 503 `gateway_busy`.
- **Apps on another machine.** The node also takes at most 120 requests a minute from each address outside its own machine, whatever they ask for, and answers more with HTTP 429 `Too many requests`. An app that sends many short calls can reach that first. To raise it, set `rateLimit.requestsPerMinute` in `config.json` and restart the node.
- **Several access keys.** Where several calls run at once, one access key never takes every place, so a busy key cannot shut the others out. With four places, one key runs at most three calls, and has at most seven of the nine that run or wait. A place that comes free goes to the key with the fewest calls running.
- **Budgets still hold.** Before a call is sent, the node sets aside the most it may cost, from the service's budget and from the key's. A call that does not fit only because of what other calls have set aside waits for one of them to end. If it would not fit without them either, it is refused with HTTP 402 `soft_ceiling` or `key_budget`. While the chain does not answer what the budget has left, such a call gets 503 `gateway_busy` with a `Retry-After` header instead. So does any call at a moment when the node's RPC endpoints disagree on a block, as nobody can say then what the budget has left.
- **What it asks of an RPC endpoint.** The node reads what a budget has left at one block, by the block's hash or by its number. At least one of its RPC endpoints has to answer contract calls for a block it names, up to 16 blocks back. While none does, every call gets that 503.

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
