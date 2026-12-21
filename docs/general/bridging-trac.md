---
status: current
version: v10
audience: human+agent
doc_type: reference
description: "How to bridge TRAC from Ethereum to Base or Gnosis for DKG nodes, staking and publishing, and where to claim TRAC once held on NeuroWeb."
---

# Bridging TRAC

TRAC is an ERC-20 token that originates on Ethereum. To use it on a DKG network — for funding nodes, staking, or publishing — you bridge it to that network. The TRAC token address on each chain is on the [Contract addresses](contract-addresses.md) page.

## Base

Bridge TRAC from Ethereum to Base with [Superbridge](https://superbridge.app/base) (or any other Base bridge). See the [Base documentation](https://docs.base.org/) for more on bridging.

## Gnosis

Bridge TRAC from Ethereum to Gnosis with the [official Gnosis bridge](https://bridge.gnosischain.com/).

## NeuroWeb

NeuroWeb is a permissionless, EVM-enabled Polkadot parachain; its native token is **NEURO** (used for gas). It evolved from the original OriginTrail Parachain via a December 2023 community governance vote. Dedicated docs live at [docs.neuroweb.ai](https://docs.neuroweb.ai/).

Bridging TRAC between Ethereum and NeuroWeb is no longer supported. In December 2026, the TRAC held on NeuroWeb was moved to a custody wallet on Ethereum. If you held or staked TRAC on NeuroWeb, claim it on Ethereum at [claim.origintrail.io](https://claim.origintrail.io). [Towards a quantum-resistant OriginTrail](towards-a-quantum-resistant-origintrail.md) explains why it moved.

### Adding TRAC on NeuroWeb to your wallet

To see your balance, first add the NeuroWeb network to your wallet:

| Setting | Value |
| --- | --- |
| Network name | NeuroWeb |
| RPC URL | `https://astrosat-parachain-rpc.origin-trail.network/` |
| Chain ID | 2043 |
| Currency symbol | NEURO |
| Block explorer | https://neuroweb.subscan.io/ |

The TRAC token address is the same on NeuroWeb mainnet and testnet:

```
0xFfFFFFff00000000000000000000000000000001
```

In MetaMask (connected to NeuroWeb): open **Assets → Import tokens** → paste the address above (the other fields auto-populate) → **Add custom token**. Your TRAC balance will then display.

This only shows your balance on NeuroWeb. To receive your TRAC on Ethereum, [claim it](https://claim.origintrail.io).
