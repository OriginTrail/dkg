---
status: current
version: v10
audience: human+agent
doc_type: how-to
description: "See what publishing on the DKG costs in TRAC, how the cost is calculated, the Context Graph deposit, and how to fund your node's wallets."
---

# Funding

Working Memory, Shared Working Memory, querying, local imports, discovery, and direct messages do not require on-chain funds.

Verifiable Memory publishing, updates, endorsement, verification, and other chain operations require gas and TRAC.

## What publishing costs

Publishing a Knowledge Asset costs TRAC, plus gas in the network's native token. Drafting and sharing cost neither.

```
TRAC cost = price per KiB per epoch × size in KiB × number of epochs
```

- **Price:** the average of the prices that Core Nodes ask, weighted by their stake. The contract reads it when you publish, so it changes over time. On 21 December 2026 it was 0.0008 TRAC on both Base and Gnosis mainnet.
- **Size:** for a public Context Graph, the size of the asset's graph data once it's serialized. One KiB is 1,024 bytes.
- **Epochs:** how long the network stores the asset. An epoch is 30 days on mainnet and 1 day on testnet. The default is 12 epochs, and `--publish-epochs` changes it.

For example, at that price a 100 KiB asset stored for 12 epochs costs 0.0008 × 100 × 12 = 0.96 TRAC.

To read the current price, call `getStakeWeightedAverageAsk()` on the network's `AskStorage` contract. The answer has 18 decimals. [Contract addresses](../general/contract-addresses.md) shows where to find the contract.

- **Updates:** an update that makes the asset larger pays for the added size over the epochs that are left. An update that doesn't make it larger has no minimum TRAC cost. Gas always applies.
- **Discounts:** a [Publishing Conviction Account](publishing-conviction.md) can pay at a discounted price.

### Context Graph registration deposit

Registering a Context Graph on-chain takes a deposit of **100 TRAC** on Base, Gnosis and Base Sepolia, plus gas. The first publish into a new Context Graph can trigger the registration.

The deposit isn't an extra fee on top of publishing: when the wallet that owns the Context Graph publishes into it, the cost comes out of the deposit first. It isn't paid back in cash. Governance can change the amount.

An eligible Publishing Conviction Account can [waive the deposit](publishing-conviction.md#use-pca-with-a-curated-context-graph).

## Fund your wallets

Your node's network is chosen at setup (default: **mainnet-gnosis**) and persisted as `config.networkConfig`; pass `--network <name>` to pick another (`mainnet-base`, `testnet`).

Async publisher wallets also need native gas, plus PCA agent registration or TRAC for direct spend. Publisher wallet identity is optional attribution, not a funding prerequisite. See [Async Publisher Wallets](async-publisher-wallets.md).

**On mainnet (gnosis / base) there is no faucet** — fund the node's operational wallets yourself with the chain's native gas token (xDAI on Gnosis, ETH on Base) and TRAC before publishing.

**On testnet**, setup flows auto-fund the generated wallets when a faucet is configured (the bundled testnet config provides one); this is skipped automatically on mainnet:

* `dkg init` — auto-funds on testnet when the faucet is reachable; has no `--no-fund` flag
* `dkg mcp setup`
* `dkg hermes setup`
* `dkg openclaw setup`

Core Node profile registration also needs funded node wallets. A fresh Core wallet file has one admin wallet plus operational wallets. The primary operational wallet needs the native gas token and enough TRAC for the initial V10 staking conviction; the admin wallet should have native gas for profile key-management and operational-wallet registration. See [Daemon Lifecycle](run-node.md#core-node-profile-registration) for the full Core checklist.

Skip funding on the `setup` commands with:

```bash
--no-fund
```

Check balances:

```bash
dkg wallet
dkg status
```

Faucet failures should not block local memory or P2P validation. They block only operations that need on-chain finality.
