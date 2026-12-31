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

## Take large calls

A service takes calls of up to 512 KiB. For a model with a longer context, name that context in `config.json` and restart the node:

```json
{
  "marketplace": {
    "seller": {
      "services": [
        {
          "model": "urn:example:model",
          "pricePerUnit": "1000000000",
          "contextTokens": 1000000,
          "backend": { "kind": "openai", "baseUrl": "https://api.example.com/v1", "model": "example-model" }
        }
      ]
    }
  }
}
```

- `contextTokens` is the model's context in tokens, at most 1,048,576. A model with a longer context can't take large calls yet. Leave the setting out and nothing changes.
- The service then takes 5 bytes for each token of context, at most 5 MiB, and up to 4,096 messages per call.
- **Check your price first.** Some providers charge more per token for long inputs. Your price per token is the same for every call, so set one that covers a long input.
- Name the context the backend really has. If it counts more tokens than a call can pay for, that call earns nothing. If the count is also more than 5% above `contextTokens`, the service takes no large calls until you restart the node. The log says so.
- The node holds 2 to 16 large calls at once, those it buys and those it sells together, by the memory Node.js may use: about one for each 256 MiB of heap.
- A backend has up to 210 seconds for a large call, whatever its `timeoutMs`. If it answers that it is busy (HTTP 429, 503 or 529), the node tries again after 10, 20 and 40 seconds.
