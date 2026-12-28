---
status: current
version: v10
audience: human+agent
doc_type: reference
description: "Check which DKG features are released, which version each guide was validated against, and which features are still only proposals."
---

# Feature availability and validation

<!-- Only the marked capability table is generated; edit scripts/docs/capabilities.json. -->

Use the running node's version and discovered capabilities. A supported baseline is a version reviewed for this guide, not a claim about the first release that introduced a feature. Newer source code and open proposals are separate from installed-package support. Minimum introduction versions remain unclaimed until release evidence establishes them.

<!-- BEGIN GENERATED: capabilities -->
| Capability | Availability | Supported baseline | Validation recorded | Owner | Reviewed |
| --- | --- | --- | --- | --- | --- |
| [First node + agent workflow](../getting-started/quickstart.md) | released baseline | 10.0.23 | CLI create/write/read/seal/share/query passed; framework conversation pending | DKG maintainers | 2026-10-13 |
| [HTTP application](../build/http-application.md) | released baseline | 10.0.23 | Released-package WM write/read, local SWM share, and committed-share replay passed; controlled error-response tests passed | DKG maintainers | 2026-10-14 |
| [Google OKF](../build/okf-tutorial.md) | released baseline | 10.0.23 | Mapping, WM import, local SWM share, completeness verification, and export passed | DKG maintainers | 2026-10-13 |
| [Two-node collaboration](../build/collaborate.md) | released baseline | 10.0.23 | Attempted; subscription blocked by chain/metadata authority; replication pending | DKG maintainers | 2026-10-13 |
| [Hermes](../integrations/hermes.md) | released baseline | 10.0.23 | Source reviewed; live framework session pending | DKG maintainers | 2026-10-13 |
| [OpenClaw](../integrations/openclaw.md) | released baseline | 10.0.23 | Source reviewed; live framework session pending | DKG maintainers | 2026-10-13 |
| [Prime Agent chat bridge](../integrations/prime-agent.md) | released baseline | 10.0.23 | Source and released CLI reviewed; live session pending; automatic memory not advertised | DKG maintainers | 2026-10-13 |
| [MCP clients](../integrations/mcp.md) | released baseline | 10.0.23 | Source reviewed; client conversation pending | DKG maintainers | 2026-10-13 |
| [Local models](../use-dkg/local-llm.md) | released baseline | 10.0.23 | Source reviewed; model execution pending | DKG maintainers | 2026-10-13 |
| [External signer](../use-dkg/external-signer.md) | released baseline | 10.2.2 | Released-package start-up, account listing, agent registration and configuration refusals passed with a local test signer ([report](https://github.com/OriginTrail/dkg/blob/main/docs/reports/released-guides-validation-20261222.md)) | DKG maintainers | 2026-12-22 |
| [Graph Computer (developer preview)](../build/graph-computer.md) | released baseline | 10.2.1 | Released-package dashboard run passed on a local node: save, approve, run, and a retry that returned the saved receipt | DKG maintainers | 2026-12-18 |
| [Neuro-symbolic reasoning and GNNs](../how-dkg-works/roadmap-and-convergence.md) | proposal | Not a released baseline | Public architecture and RFC reviewed; integrated reasoning/GNN services not claimed as released | DKG maintainers | 2026-10-14 |
| [Single-job queue cleanup CLI](../use-dkg/async-publisher-wallets.md) | released baseline | 10.2.2 | Released-package clear-job of a real failed job, repeat and unknown IDs, the unfinished-job refusal and offline refusals passed ([report](https://github.com/OriginTrail/dkg/blob/main/docs/reports/released-guides-validation-20261222.md)) | DKG maintainers | 2026-12-22 |
| [Ordinary SWM inventory observation recovery](../use-dkg/knowledge-asset-lifecycle.md) | released baseline | 10.2.2 | Released-package restarts after a worker crash during and after an ordinary share passed: the share was kept once, retries replayed the same operation and no chain transaction was sent ([report](https://github.com/OriginTrail/dkg/blob/main/docs/reports/released-guides-validation-20261222.md)) | DKG maintainers | 2026-12-22 |
| [Shared-memory restart readiness](../use-dkg/publish-and-query.md) | released baseline | 10.2.2 | Released-package restart smoke passed: the first shared-memory read after restart returned all rows ([report](https://github.com/OriginTrail/dkg/blob/main/docs/reports/released-guides-validation-20261222.md)) | DKG maintainers | 2026-12-22 |
| [Context graph publisher lists](../how-dkg-works/context-graphs.md) | source only | Not a released baseline | Unit and route tests; Hardhat proof on ContextGraphs 10.1.0 covers the default and named lists, list changes and the owning wallet; needs the 10.1.0 Hub upgrade on each chain | DKG maintainers | 2026-12-07 |
<!-- END GENERATED: capabilities -->

The Graph Computer row was checked in the dashboard of the published 10.2.1 package, on one local node with a mock chain. Running a Program through another node was not part of that check.

The 10.0.23 runtime checks used an isolated, unfunded Edge node with Oxigraph and a testnet configuration with relays disabled. They established local CLI and HTTP behavior. Peer replication, a framework conversation, production load, and paid on-chain publication remain separate checks. See the [validation record](https://github.com/OriginTrail/dkg/blob/main/docs/reports/docs-builder-validation.md).

The rows reviewed on 22 December 2026 were checked the same way on the published 10.2.2 package, on Windows with relays enabled. See the [10.2.2 validation record](https://github.com/OriginTrail/dkg/blob/main/docs/reports/released-guides-validation-20261222.md).

The [public marketplace RFC](https://github.com/OriginTrail/OT-RFC-repository/tree/main/RFCs/OT-RFC-27_NeuroSymbolic_Marketplace) describes the wider design. The part that has shipped is buying and selling model inference, which is off by default: see [where the marketplace is available](../use-dkg/marketplace-buying.md#availability-by-network). It has no validated baseline in the table above. Private planning documents are not part of the public operational contract. Consult the capability table and [External Signer guide](../use-dkg/external-signer.md) before using external signing with your installed version.
