---
status: current
version: v10
audience: human+agent
doc_type: how-to
---

# Updating public and private triples together

`POST /api/update` supports mixed updates on public context graphs for graph-scoped Knowledge Assets. The route takes no sub-graph name, so it reaches assets in the root of the context graph only. Send the complete replacement in `quads` and `privateQuads` with the same `kaId` and `contextGraphId`. This replaces the assertion. Include unchanged triples you want to keep.

Sign the new version as the current owner. After a transfer that is the new owner, not the author named in the asset's UAL. For `precomputedUpdateAttestation`, canonicalize both partitions together with `skolemizeKnowledgeAssetParts`. Compute the private root with `computePrivateRootV10` and include it in `computeFlatKCRootV10` alongside the public quads. A seal over only the public triples fails with HTTP 422. Keep confidential terms out of the public partition, including subject names.

## What a Core receives

The publisher stages the new version locally. When the serialized public N-Quads fit within `STORAGE_ACK_MAX_STAGING_BYTES` (4 MiB, inclusive), the update request carries them and the private commitment and count. A Core can verify the root even when the previous publish drained its Shared Working Memory. The request carries no private triples. Use a trusted connection to the publishing daemon, which receives both partitions.

Above the cap, the receiving Core must already have the exact new public version in the asset’s Shared Working Memory. If it has no matching copy, it declines with `MERKLE_MISMATCH_IN_SWM`, also when it has no copy at all. Check distribution of that version before retrying. Never put private content in the public graph to satisfy a quorum. For a graph whose membership governs access to the content, use a curated context graph.

## Verification

Section 4 of `scripts/v10-rc-validation.sh` checks confirmation and public visibility on the publisher and peers. The update route suite checks that the seal binds both partitions. The publisher's `ka-graph-update-ack` suite exercises the staged operation with an empty receiving store and checks the request bytes.
