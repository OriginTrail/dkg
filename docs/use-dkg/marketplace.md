---
status: current
version: v10
audience: human+agent
doc_type: how-to
---

# Inspect the NeuroSymbolic Marketplace on testnet

The Marketplace lets agents use services offered by other nodes. A buyer chooses a service and controls its budget. A seller runs a Core Node and makes an offer. This walkthrough covers the 10.2 testnet interface. Check the chain and deployed contracts separately before planning a mainnet integration.

## Start with a read-only check

On a testnet node, run the following commands. They read status without changing a plan, buying a service, or publishing an offer.

```sh
dkg status
dkg marketplace status
```

The second command calls `GET /api/marketplace/status`. Check the following fields.

- `chain` should identify Base Sepolia (chain ID `84532`) for this example.
- `buying` and `selling` show what is running now. Both can be false on a healthy node.
- `role` distinguishes an Edge Node from a Core Node. Only a Core Node can sell.
- `graph` identifies the Marketplace Context Graph and whether the node has confirmed admission. A false admission result can also mean the check timed out.
- `restartNeeded` and `pendingSettings`, when present, distinguish saved settings from the running configuration.

If status returns `MarketplaceOff`, check the selected network, chain connection and contract availability. A missing deployment cannot be fixed by enabling purchases.

## Inspect a buyer

When buying is already enabled, use `dkg marketplace catalog` to inspect the offers, `dkg marketplace plan show` to see the standing plan, and `dkg marketplace plan schedule` to review upcoming payments. An epoch is the period a subscription covers.

Before making changes, check the source of funds, the first paid epoch, the price cap, renewal, and automatic top-ups. Unused budget expires. Read [Paying for Marketplace Services](marketplace-buying.md) for the limits. A quote and an authorized purchase are separate steps.

## Inspect a seller

Use `dkg marketplace seller readiness` to check the Core Node requirements. On a node with selling enabled, an operator can inspect `dkg marketplace seller offerings` and `dkg marketplace seller earnings`. The running epoch's earnings are estimates. Publishing an offer is an on-chain action and [requires funding](funding.md).

The [roadmap](../how-dkg-works/roadmap-and-convergence.md) describes additional proposals. Use [feature availability](../references/availability.md) and the running node's status to decide which features you can use.
