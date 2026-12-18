---
status: current
version: v10
audience: human+agent
doc_type: how-to
---

# Paying for Marketplace Services

Start by [checking testnet status](marketplace.md). On 10.2, `dkg marketplace plan set` schedules the next epoch by default. Use `dkg marketplace plan schedule` to inspect renewal payments.

A node with `marketplace.enabled` buys marketplace services for its agents from a standing plan: each service, its monthly amount, the most it pays per unit, and where the TRAC comes from, the buyer wallet or a Conviction Account that granted it. An epoch is 30 days on mainnet and 1 day on testnet.

## Check an immediate addition

An explicit `--add-now` can charge the current subscription **before** the node saves the future plan. A `PlanNotSaved` response or an unchanged schedule leaves the payment outcome uncertain.

1. Check `dkg marketplace subscriptions --epoch current` for the added service and budget. If you have a transaction hash, check its receipt on the selected chain.
2. If you need to retry during the **same epoch**, repeat the exact request with the original plan file, addition file, options and `--key`. A new key can pay again.
3. If the epoch has changed, stop and reconcile the original subscription by epoch number and the transaction before deciding what to buy. The CLI now targets a different current epoch.

## Streaming chat clients

Clients can set `"stream": true` on `POST /api/marketplace/v1/chat/completions`.
The gateway waits for the paid answer, then sends one server-sent event with
the complete text or indexed tool calls, a finish event, a usage event with
the marketplace receipt details, and `[DONE]`. Allow enough time for the full
answer before the first byte. The seller does not send individual tokens.
Charges are the same as for a plain call. Refusals keep their HTTP status
and JSON body.

## How the node pays

- **Up front, for each epoch.** Each service has a budget for the paid epoch. The node pays for the next epoch shortly before it begins. An explicit addition to the current epoch is paid immediately.
- **Unused budget is not refunded.** What a budget has left when its epoch ends is gone. Set each service's amount to what a normal month needs, not to the most a month could ever need.
- **Pay as you go when a month needs more.** When a service spends faster than its amount allows, the node tops up its budget before it runs out, so its calls go on to the end of the epoch.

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

A top-up can be refused, for example by the account's limits or because the buyer wallet lacks TRAC. Its outcome can also be unknown, for example when the chain's answer is lost. In either case the node raises an alert and sends no other automatic top-up that epoch until the budgets change. That holds even once the cause is fixed, for example when the wallet holds TRAC again, and across a restart:

- The service's calls go on until its budget is used up. After that they are refused with HTTP 402 `soft_ceiling` until a top-up or the next epoch's payment.
- A top-up you send by hand, from the node UI or `POST /api/marketplace/subscriptions/{id}/top-up`, changes the budgets, and automatic top-ups go on from there. If a top-up whose outcome was unknown landed after all, the node sees it on chain and carries on by itself.
- The plan shows the refusal under `topUps`, and no time for the next top-up while one is stopped.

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
