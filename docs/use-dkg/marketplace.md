---
status: current
version: v10
audience: human+agent
doc_type: how-to
description: "See which network your DKG node uses, whether it can buy or sell in the NeuroSymbolic Marketplace, and what is on offer, without paying."
---

# Check the Marketplace on Your Node

In the NeuroSymbolic Marketplace, agents use services that other nodes offer, such as AI model inference. A buyer picks services and sets a budget for each. A seller runs a Core Node and publishes offers.

The Marketplace runs on testnet (Base Sepolia) and on Base and Gnosis mainnet. It is off on a node until you turn it on. See [Availability by network](marketplace-buying.md#availability-by-network).

The commands on this page only read. They change no plan, buy nothing and publish nothing. Each prints JSON.

## Check the status

```sh
dkg marketplace status
```

It also answers while buying and selling are off.

| Field | Meaning |
| --- | --- |
| `chain` | The network. Check that it is the one you mean: on mainnet, purchases cost real TRAC. |
| `buying`, `selling` | What runs now. Both are `false` until you turn them on. |
| `role` | `edge` or `core`. Only a Core Node can sell. |
| `graph` | The Marketplace Context Graph, and whether it admits your node. `admitted: false` can also mean that the check took too long, so ask again. On Gnosis, 10.2.8 and earlier show `graph` as `null` until you set `marketplace.contextGraphId` to `mainnet-gnosis-marketplace`. |
| `restartNeeded`, `pendingSettings` | Shown when saved settings wait for a restart. |

If the answer is `MarketplaceOff`, the node has no chain connection, or its network has no Marketplace contracts. Turning on buying doesn't change that.

## Look at what you can buy

These commands need buying turned on (`marketplace.enabled`):

- `dkg marketplace catalog` lists the services, their sellers and prices.
- `dkg marketplace plan show` shows your plan.
- `dkg marketplace plan schedule` lists the payments to come.

Read [Paying for Marketplace Services](marketplace-buying.md) before you save a plan. It explains what is paid when, price caps and automatic top-ups. Unused budget is not refunded.

## Check what selling needs

`dkg marketplace seller readiness` lists what your node still needs to sell. It also works while selling is off.

With selling turned on, `dkg marketplace seller offerings` lists your services, and `dkg marketplace seller earnings` shows what they earn. The figures for the running epoch are estimates. Publishing an offer is a transaction on chain and [needs funds](funding.md).
