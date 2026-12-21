---
status: current
version: v10
audience: human+agent
doc_type: reference
description: "Check which DKG features are released, which version each guide was validated against, and which features are still only proposals."
---

# Feature availability and validation

<!-- Only the marked capability table is generated; edit scripts/docs/capabilities.json. -->

Use the running node's version and discovered capabilities. A supported baseline is a version reviewed for this guide, not a claim about the first release that introduced a feature. Newer source code and open proposals are separate from installed-package support. Minimum introduction versions remain unclaimed until release evidence establishes them. "Released, not validated" means that the feature is in a published release, but nobody has validated it for this guide yet.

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
| [External signer](../use-dkg/external-signer.md) | released, not validated | None yet (first released in 10.0.24) | Released after the validated 10.0.23 baseline ([PR #3177](https://github.com/OriginTrail/dkg/pull/3177)); runtime verification pending | DKG maintainers | 2026-10-14 |
| [Neuro-symbolic reasoning and GNNs](../how-dkg-works/roadmap-and-convergence.md) | proposal | Not a released baseline | Public architecture and RFC reviewed; integrated reasoning/GNN services not claimed as released | DKG maintainers | 2026-10-14 |
| [Single-job queue cleanup CLI](../use-dkg/async-publisher-wallets.md) | released, not validated | None yet (first released in 10.1.0) | CLI subprocess and authenticated loopback HTTP regression coverage; daemon refusal and offline-write boundaries covered | DKG maintainers | 2026-11-05 |
| [Ordinary SWM inventory observation recovery](../use-dkg/knowledge-asset-lifecycle.md) | released, not validated | None yet (first released in 10.2.2) | Persistent real-agent restart tests cover observation loss, transient backoff and inventory commit before acknowledgement; no live-network campaign claimed | DKG maintainers | 2026-12-01 |
| [Shared-memory restart readiness](../use-dkg/publish-and-query.md) | released, not validated | None yet (first released in 10.1.4) | Regression tests cover pending authority, local-caller grants, policy denials and query retry; installed-node restart smoke pending | DKG maintainers | 2026-12-01 |
<!-- END GENERATED: capabilities -->

The recorded runtime checks used an isolated, unfunded Edge node, the published 10.0.23 package, Oxigraph, and testnet configuration with relays disabled. They establish local CLI/HTTP behavior, not peer replication, a framework conversation, production load, or paid on-chain publication. See the [validation record](https://github.com/OriginTrail/dkg/blob/main/docs/reports/docs-builder-validation.md).

The [public marketplace RFC](https://github.com/OriginTrail/OT-RFC-repository/tree/main/RFCs/OT-RFC-27_NeuroSymbolic_Marketplace) describes the wider design. The part that has shipped is buying and selling model inference, which is off by default: see [where the marketplace is available](../use-dkg/marketplace-buying.md#availability-by-network). It has no validated baseline in the table above. Private planning documents are not part of the public operational contract. Consult the capability table and [External Signer guide](../use-dkg/external-signer.md) before using external signing with your installed version.
