---
status: current
version: v10
audience: human+agent
doc_type: reference
description: "Why TRAC held on NeuroWeb moved to Ethereum in December 2026, how to claim yours, and how OriginTrail is preparing for quantum computing."
---

# Towards a quantum-resistant OriginTrail

## Building a quantum-resistant OriginTrail and removing avoidable risks now

OriginTrail is working to become quantum-resistant before quantum computing poses a practical threat to the cryptography it relies on. We also take the same approach to every other risk we can identify: deal with it early, before it can affect the network or its users. This announcement covers two such steps: updating the OriginTrail protocol for quantum resistance, and moving dormant TRAC from NeuroWeb to secure custody on Ethereum.

In an expedited vote, NeuroWeb governance has approved a proposal to move approximately 18 million TRAC held on NeuroWeb to a secure custody wallet on Ethereum. The transfer is complete, and claims are open: if you held or staked TRAC on NeuroWeb, [claim it on Ethereum](https://claim.origintrail.io). The withdrawal deadline is 18 June 2027.

Once claimed on Ethereum, TRAC has a more direct path into the conviction systems of the OriginTrail Decentralized Knowledge Graph (DKG) V10.

### Key details

| **Item** | **Detail** |
| --- | --- |
| Proposal | Bulk transfer of TRAC held on NeuroWeb to a custody address on Ethereum |
| Amount | Approximately 18 million TRAC (**18,102,949.298 TRAC**) |
| Vote | NeuroWeb referendum 38, passed Dec 8 2026 in an expedited vote |
| Custody address | [0xB53d949Fa90D83D7A63A7333536962ED6FB1255f](https://etherscan.io/address/0xB53d949Fa90D83D7A63A7333536962ED6FB1255f) |
| Claims | Open at [claim.origintrail.io](https://claim.origintrail.io) |
| Claim contract | [0x522e1d38E795Ba990c67F19246B3F17d5c72541e](https://etherscan.io/address/0x522e1d38E795Ba990c67F19246B3F17d5c72541e) on Ethereum |
| Withdrawal deadline | 18 June 2027 |
| Owner action | Claim your TRAC on Ethereum. After that, you can commit it to DKG V10 conviction. |

### Why now

Around 18 million TRAC on NeuroWeb has been dormant since DKG V10 launched. Meanwhile V10 has since gained meaningful traction on Gnosis and Base: publishers there have committed 15 million TRAC through V10 conviction accounts, about 4.5 times what they paid to publish on those chains under V8 in the 12 months to December 2025.

Users who have increased their presence on Gnosis and Base cite three reasons:

- Reduced support for security updates
- Recent exploits in the Polkadot ecosystem
- Fading support for parachain ecosystems

The bridge itself is also changing. Snowbridge V1 is being deprecated. Its maintainers plan to slow V1 relaying, raise V1 fees and then close V1 channels, moving remaining integrations to Snowbridge V2.

NeuroWeb governance has also been a target of hackers. In recent months, there were three attempts to use governance maliciously to exploit TRAC bridging infrastructure on NeuroWeb. The NeuroWeb council responded promptly and blocked each one. The safeguards held, but while the TRAC stayed on NeuroWeb, it remained a target.

AI systems are evolving fast, and OriginTrail is part of that evolution. Our pre-emptive security practices therefore keep pace.

### What this means for TRAC owners

- Your TRAC has moved to Ethereum, and you claim it there at [claim.origintrail.io](https://claim.origintrail.io).
- If an Ethereum-style address (`0x...`) held or staked your TRAC, connect the wallet that manages it and withdraw to the same address on Ethereum. You pay the Ethereum network fee in ETH.
- If a Polkadot-style address (`gJ...` or `5...`) held your TRAC and it isn't linked to an Ethereum-style address, [register an Ethereum address](https://claim.origintrail.io/register/), and the TRAC is sent there.
- Once claimed on Ethereum, TRAC has a more direct path into DKG V10's conviction systems: publisher conviction and staker conviction.

### Post-quantum readiness

OriginTrail has been proactively preparing for a post-quantum future. There is currently no practical attack that threatens the cryptographic security of the DKG, however that might change in the near to mid-term.

AI-driven research in cryptography has prompted new statements from security agencies. On 2 December 2026, the [NSA advised](https://www.nsa.gov/Press-Room/Press-Releases-Statements/Press-Release-View/Article/4662430/nsa-advises-immediate-transition-to-post-quantum-cryptography-to-protect-nation/) owners, operators and vendors of US National Security Systems to immediately accelerate their transition to post-quantum cryptography. On 1 December 2026, the [UK NCSC](https://ncsc.gov.uk/news/ncsc-statement-on-recent-post-quantum-cryptography-research) called the research significant theoretical work. It said deployed post-quantum algorithms are not threatened and kept its migration advice unchanged.

We read that as a reason to move early. We are updating the OriginTrail protocol to take a proactive stance on quantum resistance, and will share a more detailed roadmap in the coming period. The focus is a secure, thoughtful transition that safeguards the network and its users over the long term.

### What happens next

The transfer to Ethereum is complete. Once you've claimed your TRAC, you can [bridge it](bridging-trac.md) to Base or Gnosis and commit it to DKG V10 publisher or staker conviction.

The claiming interface will never ask you to send tokens or share a seed phrase. Use only links published on official OriginTrail channels.

**[Claim your TRAC](https://claim.origintrail.io)**
