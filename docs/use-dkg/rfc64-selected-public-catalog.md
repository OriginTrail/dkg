# RFC-64 catalog activation and staged rollout

On a persistent DKG 10.0.16 node, RFC-64 catalog synchronization is enabled by
default. Omitting both RFC-64 configuration blocks does not disable it. Normal
DKG lifecycle facts determine which Context Graphs this node is responsible for:

- an Edge subscription selects a public CG;
- Core public hosting selects a public CG; and
- independently verified current membership selects a private CG.

The node resolves authority for each responsibility from trusted local and
finalized-chain state. Unknown policy, missing membership, and incomplete
authority stay fail-closed. Unsubscribing removes an Edge responsibility without
deleting data that was already verified. The normal persisted-subscription
rehydration limit still bounds the work activated at startup.

`rfc64Catalog` is therefore an optional operator-control and compatibility-seed
block, not the source of ordinary lifecycle selection. Use it to stage a bounded
rollout, apply a global stop, or provide independently verified policy, roster,
provider, and authoring inputs for an explicit graph. The deprecated
`rfc64PublicCatalog` block remains supported for selected-public compatibility,
but new operational controls belong under `rfc64Catalog`.

Setting `rfc64Catalog.enabled` to `false` is a compatibility rollback for the
current release: it changes all ordinary responsibilities back to the legacy
lane. Omission is different and keeps the 10.0.16 RFC-64 default. Prefer the
rollout controls below for staged operation because they preserve verified
catalog state and make the intended authority visible in status.

An explicit bootstrap manifest does not subscribe an Edge node to its CGs.
Existing `contextGraphs`, live subscriptions, and persisted restart state still
decide what the Edge follows. Core nodes retain their configured hosting
responsibilities. Neither lifecycle discovery nor a bootstrap manifest turns a
discovered peer into an authority or weakens policy, roster, or peer-identity
verification.

Only an operator-pinned `completeSwmProviders` peer may prove an entire selected
SWM scope terminal. Without that assertion, recovery retains multi-peer union
convergence and never treats one ordinary peer's local manifest as graph-complete.
Private recovery remains membership-gated, and finalized VM reconciliation
remains chain-authoritative.

## Configuration

For a one-graph canary, add this control block to `~/.dkg/config.json`:

```json
{
  "rfc64Catalog": {
    "rollout": {
      "defaultMode": "legacy",
      "killSwitch": false,
      "contextGraphModes": {
        "0x.../canary-cg": "shadow"
      }
    }
  }
}
```

`defaultMode: "legacy"` is the bounding control: existing, newly discovered,
and otherwise unlisted responsibilities stay on the legacy lane. Only the
listed CG enters shadow mode. After validating it, change that CG to `catalog`
and restart; leave the default at `legacy` until the next cohort is explicitly
listed.

The older selected-public compatibility shape remains accepted when an operator
must pin a complete policy and provider manifest:

```json
{
  "rfc64PublicCatalog": {
    "rollout": {
      "killSwitch": false,
      "contextGraphModes": {
        "0x.../selected-public-cg": "shadow"
      }
    },
    "autoPublish": {
      "peers": ["12D3Koo...receiver"],
      "catalogIssuerDelegationExpiresAt": "1893456000000"
    },
    "bootstrap": {
      "retryIntervalMs": 30000,
      "acceptedPublicPolicies": [
        {
          "policyEnvelope": {
            "issuer": "0x...verified-policy-issuer",
            "objectType": "ContextGraphPolicyV1",
            "payload": {
              "networkId": "base:84532",
              "contextGraphId": "0x.../selected-public-cg",
              "governanceChainId": "...",
              "governanceContractAddress": "0x...",
              "ownershipTransitionDigest": null,
              "era": "0",
              "version": "0",
              "previousPolicyDigest": null,
              "accessPolicy": 0,
              "publishPolicy": 1,
              "publishAuthority": null,
              "publishAuthorityAccountId": "0",
              "projectionId": "cg-shared-v1",
              "administrativeDelegationDigest": null,
              "source": {
                "kind": "finalized-chain",
                "chainId": "...",
                "contractAddress": "0x...",
                "blockNumber": "...",
                "blockHash": "0x..."
              },
              "effectiveAt": "...",
              "issuedAt": "..."
            },
            "signatureEvidence": { "kind": "none" },
            "signatureSuite": "eip191-personal-sign-digest-v1"
          },
          "completeSwmProviders": ["12D3Koo...complete-swm-provider"],
          "targets": [
            {
              "authorAddress": "0x...catalog-author",
              "providers": ["12D3Koo...provider-primary", "12D3Koo...provider-backup"]
            }
          ]
        }
      ]
    }
  }
}
```

`enabled: true` remains accepted but is redundant. `enabled: false` on the
unified block disables release-native RFC-64 selection for all responsibilities
as a compatibility rollback. The operational emergency stop is the dedicated
`rollout.killSwitch`; it stops Track-2 protocols and workers, restores the
ordinary legacy correctness lane for responsible CGs, and does not delete
verified catalog data. Clearing the switch restores each configured desired
mode after restart.

Each graph may be assigned exactly one restart-stable mode. An override may be
declared before the graph is discovered so the first lifecycle transition uses
the intended lane:

- `legacy`: only the existing durable/SWM correctness path runs; Track 2 is dormant;
- `shadow`: the existing path stays authoritative while Track 2 fetches and durably
  stages signed heads for comparison, without activating catalog content; or
- `catalog`: Track 2 is authoritative for SWM and every overlapping legacy
  durable/SWM recovery path is excluded.

Unlisted responsibilities use `rollout.defaultMode`. If `defaultMode` itself is
omitted, it resolves to `catalog`, preserving the 10.0.16 default. For a bounded
canary, set `defaultMode` to `legacy`, list only the canary as `shadow`, verify
it, then advance that explicit override to `catalog`. `defaultMode` belongs only
under `rfc64Catalog`; the deprecated public-only block remains scoped to its
manifest.

RFC-64 rollout configuration is snapshotted during daemon startup. Changes to
`defaultMode`, `contextGraphModes`, `killSwitch`, activation, policy, roster, or
provider bindings require a daemon restart. Finalized public VM reconciliation
remains chain-inventoried in every per-CG mode.

Release-native chain authority retains the exact event block number and hash in
the policy object as auditable provenance. When an operator-selected authority
anchor can include a non-consensus-final event, a reorg can therefore give the
same logical authority generation a different `policyDigest`. Peers fail closed
while their accepted digests differ. The recurring authoritative refresh may
replace the orphaned source coordinates at the same policy era/version only
when every other policy field and the complete roster generation are unchanged;
any semantic change still requires the ordinary monotonic high-water advance.

The example shows structure only. Do not invent or copy placeholder control
values. The complete `policyEnvelope` must be the output of an independent
finality/policy verifier. The daemon validates the canonical policy before the
network transport starts and rejects non-public policies, duplicate selections,
unknown fields, non-canonical identifiers, oversized manifests, and any policy
whose `networkId` differs from the daemon's effective `chain.chainId`.

`completeSwmProviders` is optional and stronger than a target's `providers`.
Each listed peer is an operator assertion that the peer serves the complete
public SWM snapshot for this exact accepted policy generation. Catch-up then
contacts that peer for SWM first and may stop the SWM fan-out after verified
coverage, while VM remains chain/curator driven. Omit this field unless that
graph-wide property has been established; ordinary per-author catalog providers
do not imply it.

`autoPublish` is optional compatibility configuration for explicit bootstrap
authoring controls, including announcement peers and delegation bounds.
Release-native 10.0.16 responsibilities maintain their signed SWM inventories
and catalog projections from ordinary durable share/finalization lifecycle
events when current authority and signing capability are available. Receiver-
only nodes do not need `autoPublish`.

`deploymentProfile` is also optional on a normal chain-connected node. When it
is omitted, the agent resolves the chain ID and Knowledge Assets Lifecycle
address from its trusted chain adapter. An explicit override is intended for a
deterministic harness and must exactly match the selected network.
Its `networkId` and numeric `assertedAtChainId` are checked against the same
effective chain identity before subscriptions, stores, or agent startup begin.

### Experimental Releases 1-3: selected private SWM, VM, and provider failover

`rfc64Catalog` is the additive policy-neutral form. Release 1 lets a current
member recover SWM for one explicitly selected owner-signed, unregistered
private CG from one pinned complete provider. Release 2 also accepts a
registered private CG whose policy source is `finalized-chain`. For that graph,
the receiver recovers SWM from the same pinned provider and materializes VM
from the exact finalized chain ordinal set before it commits the catalog head.
Release 3 accepts 1-8 current roster providers for the same exact graph-complete
head. It discovers at most four providers at once, selects the highest exact
head, rejects a same-version conflict, and retries another retained provider
when a transfer fails.

Verified control objects and KA bundles are stored as they arrive. A retry or
process restart reads these objects from the local durable cache. It does not
download the same verified bytes again. Private status exposes only aggregate
attempt, switch, backoff, cache, network, and byte counters. It does not expose
private provider identities.

Private VM recovery fails closed. The accepted roster must bind to the exact
policy digest. The catalog author and the content provider must be current
members. Content requests use the private V2 scoped protocols; the public V1
protocols do not serve private data. The chain lists an author's assets for the
whole graph, while a catalog covers one of its sub-graphs. An author asset
without a row in the catalog is therefore accepted when the node already holds
the exact finalized version, in whichever sub-graph. An asset that was
transferred and then updated by its new owner can no longer be supplied by the
former owner's catalog, even if that catalog still has a row for it. The new
version must be held in the sub-graph that the catalog covers, and the former
owner's row does not stay in shared memory. Each new head first writes the row
there. Once the chain shows the transfer, the node takes the row out again and
puts back what was there before, unless that came from this catalog too. If the
node stops in between, the row stays until a peer announces the head again. The
node then removes the row, but what was there before is lost. The row stays if
it is newer than that version and its author owns the asset again. If the node
does not hold the version, status reports `known-incomplete` with reason
`no-authorized-provider`, and the head is tried again. The receiver does not use
a public or curator fallback.

Release 2 private VM recovery supports only the root catalog
(`subGraphName: null`). A private named-subgraph catalog is rejected before any
chain read or store change. Named-subgraph VM recovery needs an authoritative
chain-to-catalog lane map and is not inferred from the asset author.

The bounded operator shape is:

```json
{
  "rfc64Catalog": {
    "rollout": {
      "killSwitch": false,
      "contextGraphModes": {
        "0x.../selected-private-cg": "shadow"
      }
    },
    "bootstrap": {
      "acceptedPolicies": [
        {
          "policyEnvelope": "<canonical independently verified ContextGraphPolicyV1 envelope>",
          "rosterEnvelope": "<canonical independently verified MemberRosterV1 envelope>",
          "completeSwmProviders": [
            "12D3Koo...private-provider-a",
            "12D3Koo...private-provider-b"
          ],
          "targets": [
            {
              "authorAddress": "0x...catalog-author",
              "providers": [
                "12D3Koo...private-provider-a",
                "12D3Koo...private-provider-b"
              ]
            }
          ]
        }
      ]
    },
    "accessPolicyAuthority": {
      "localAgentAddress": "0x...current-local-member",
      "peerAgentBindings": [
        {
          "peerId": "12D3Koo...private-provider-a",
          "agentAddress": "0x...current-roster-provider"
        },
        {
          "peerId": "12D3Koo...private-provider-b",
          "agentAddress": "0x...other-current-roster-provider"
        }
      ]
    }
  }
}
```

The envelope strings above stand for full JSON objects; they are abbreviated
only to keep the example readable. `peerAgentBindings` is manual operator trust,
not discovery output. Every private target or complete provider needs an exact
binding to a current roster member with the `provider` role. The local address
must also be a current member. The daemon rejects a missing or conflicting
policy, roster, provider binding, network, or local membership before it starts.

Releases 1-3 do not follow roster successors automatically. When a member is
removed, install the new independently verified policy/roster snapshot, remove
obsolete peer bindings, and restart the node. This fences the removed peer from
new transfers. Content already received by that member cannot be
revoked.

`rfc64PublicCatalog` remains valid. If both blocks select the same CG, their
canonical policy, targets, and completeness assertion must be identical; a
conflict stops activation.

## Verify activation

Restart the daemon and inspect `GET /api/status`:

The public compatibility block lists public targets only. Private provider
identities stay out of status. The `rfc64Catalog.privateRecovery` array gives
local aggregate counts, the effective mode, whether VM is required, and safe
completion reasons. In each entry, `failingTargetCount` is the number of targets
whose last check ended with an error, whatever their outcome, so it also shows
an applied target whose provider is gone.
`rfc64Catalog.rollout` exposes `defaultMode`, the per-CG
mode map, and the kill-switch state. Its `configuration` block repeats the
privacy-safe effective default and counts overrides without revealing private
graph identifiers. On edges,
`runtimeSelection.selectedContextGraphs` is the current subscribed intersection
of the eligible runtime responsibilities, derived directly from the canonical
live subscription registry. Sync-scope tracking does not select RFC-64
independently. Bootstrap targets for eligible but unsubscribed CGs report
`inactive`.

The same block exposes `authorityRpcCircuit`, containing only `state`,
`consecutiveExhaustions`, and `retryAtMs`. `open` means authority reads are
cooling down after all configured RPC endpoints were exhausted. `half-open`
means the cooldown has elapsed while an exhaustion is still outstanding:
recovery is not proven until an authority read actually reaches a provider, so
the node reports `half-open` from the retry deadline onward whether or not a
probe is running — an idle node stays there until its next scheduled authority
read. `closed` is normal. This status omits endpoint URLs, RPC payloads, and
graph identifiers.

A brief `half-open` after each exhaustion is expected. Treat it as a signal
only when it persists across several refresh intervals on a node that is
actively syncing registered graphs: that means authority reads keep failing to
reach the pool, and `consecutiveExhaustions` shows how far the backoff has
escalated.

```json
{
  "rfc64Catalog": {
    "rollout": {
      "defaultMode": "legacy",
      "killSwitch": false,
      "contextGraphModes": {
        "0x.../canary-cg": "shadow"
      }
    },
    "configuration": {
      "defaultMode": "legacy",
      "legacyOverrideCount": 0,
      "shadowOverrideCount": 1
    },
    "authorityRpcCircuit": {
      "state": "closed",
      "consecutiveExhaustions": 0,
      "retryAtMs": null
    }
  }
}
```

```json
{
  "rfc64PublicCatalog": {
    "enabled": true,
    "selectedContextGraphs": ["0x.../selected-public-cg"],
    "rollout": {
      "killSwitch": false,
      "contextGraphModes": {
        "0x.../selected-public-cg": "shadow"
      }
    },
    "autoPublishEnabled": true,
    "service": {},
    "bootstrap": {
      "running": false,
      "pass": 1,
      "targets": [
        {
          "mode": "shadow",
          "outcome": "shadow-staged",
          "providerPeerId": "12D3Koo...provider-primary",
          "appliedHeadDigest": null,
          "stagedHeadDigest": "0x...",
          "catalogVersion": "50",
          "inventoryRowCount": "50",
          "lastError": null
        }
      ]
    }
  }
}
```

The independent scheduling-default projection is visible even when no signed
catalog is configured:

```json
{
  "rfc64SelectedPublicSync": {
    "defaultEnabled": true,
    "requestedContextGraphs": ["0x.../selected-public-cg"],
    "requestedContextGraphCount": 1,
    "catalogBackedContextGraphs": []
  }
}
```

`requestedContextGraphs` is the agent's live explicit scheduling scope. Entries
are not classified as public merely by appearing there: the public-CG catch-up
boundary applies selected scheduling, while the private-CG boundary ignores it
and retains curator recovery. Each shared-memory request of a public-CG
catch-up job checks, when it starts, that an accepted RFC-64 public policy
admits the selected lane for that CG; if none does, that request is recorded
as not attempted rather than as a peer failure. `/api/status` needs no token,
so only a request with the node-operator token (or any request when API auth
is off) gets the whole scope; any other request gets only the entries that are
also in `catalogBackedContextGraphs`.
`requestedContextGraphCount` is the size of the whole scope either way.

### Repair an existing public graph

Readiness recorded by an older release does not prove that every historical SWM
snapshot was visited. An operator can request one bounded reconciliation without
resetting the graph's current ready state:

```bash
dkg subscribe <context-graph-id> --repair
```

The equivalent API request is:

```json
{
  "contextGraphId": "<context-graph-id>",
  "includeSharedMemory": true,
  "forceCatchup": true
}
```

For a public graph this enters the RFC-64 selected scheduler and resumes large
snapshot walks across bounded continuation jobs. The switch is off by default
and applies to this request only. Concurrent requests for the same graph dedupe
onto its active job. Run repairs in small waves and gate the next wave on catch-up
status, store backpressure, CPU, and disk headroom. Ordinary peers contribute to
multi-peer union convergence; only an operator-pinned `completeSwmProviders`
peer can prove the selected SWM scope terminal.

For a signed-catalog target gate, activation alone is not sufficient. Every
intended target must report `outcome: "applied"`, a non-null
`appliedHeadDigest`, and the expected `inventoryRowCount`. A `not-found` or
`failed` target is a failed catalog gate even if ordinary durable sync reports
done. For a configuration that uses only `completeSwmProviders`, `targets` may
be empty; gate that lane by exact SWM asset/byte coverage before and after
receiver restart, plus exact chain-derived VM coverage. In either mode, test
provider loss/failover explicitly.

An applied target stays `applied` when a later check fails, for example because
its provider can't be reached. `lastError` then says why and `updatedAtMs` when,
until a check works again. The head, version and row count stay those of the last
check that worked. A newer head that the node applied since then, for example
after an announcement, shows once a check works again. `privateRecovery` counts
such a target as `applied`, and `failingTargetCount` includes it.

## Current boundary

This release enables release-native RFC-64 responsibilities from ordinary DKG
lifecycle state and retains explicit bootstrap targets for compatibility and
controlled recovery. Authority remains fail-closed: registered graphs use
finalized chain state, private graphs require verified current membership, and
only an operator assertion may mark a provider graph-complete. Broad automatic
provider trust is not inferred from peer discovery.

## Ordinary share observation recovery

On a persistent node, a new local ordinary share records its exact author, seal digest,
asset coordinate and immutable share operation before its SWM commit. This reuses the
node-owned `owed-share-inventory-v1` queue with version-2 records (at most 4 KiB each).
An immutable promote envelope alone cannot represent an unfinished observation: it
has no acknowledgement state. Existing bound jobs keep their queue ownership and
version-1 post-commit markers. Retained ordinary shares wake that durable owner after
commit, including when pointer stamping fails; they do not also start a detached
observer. Ephemeral nodes retain process-local observation only.

At startup and during bounded background retries, the owner rechecks the exact shared
workspace head and seal, current signing authority, selected catalog lane, authority
generation and VM confirmation. An inactive lane retains work for later settlement.
Reopening WM does not invalidate the previous shared head. A strictly newer head or a
confirmed public asset excludes the old row; policy exclusion removes its marker.
A precommit intent with no matching committed head waits for the existing share
operation to finish; this observer cannot replay a promotion or submit a transaction.
A discarded or replaced uncommitted intent is retired. Corrupt evidence, permanent
signer failure and storage errors retain the marker and log bounded-backoff failures
for inspection. Shutdown drains the running attempt before persistence is closed.

An acknowledged inventory row plus accepted projection scheduling removes the marker.
If the process stops after the inventory commit but before removal, restart observes
the existing row and schedules projection without another inventory mutation. Remote
captures and deliberately legacy/catalog-disabled shares do not create local signing
obligations. Previously completed shares without a marker are not backfilled by
scanning stored seals or remote metadata. This cutover applies to new local ordinary
shares; an existing promote job can acquire ownership when replayed by its own worker.
Older binaries preserve but cannot consume version-2 files: drain them with this
version before downgrade. Pending or unreadable files must not be deleted merely
because they are old; completed and deliberately excluded files are garbage-collected
by acknowledgement. No chain publication is performed by this recovery owner.

## Confirmed publication obligations

For catalog-enabled root graphs, a confirmed publication records a version-2
placement obligation in the existing inventory SQLite database before its
completion tail returns. The record is independent of the currently resolved
catalog lane and includes the canonical author seal, its digest and the exact
assertion identity. It stores seal metadata only; private assertion payloads do
not enter the repair queue. The encoded record is bounded to 8 KiB.

An unavailable or inactive lane leaves that obligation pending. The supervisor
resolves current authority when it retries. Private finalized-chain lanes prove
or place the exact sealed asset; public lanes remove only its matching SWM
inventory row and request ordinary projection. Catalog-disabled and legacy
rollout modes do not create new obligations. Retained recovery evidence still
requires a durable marker even if catalog authoring is later disabled. New queued
requests retain their admission-time selection; older confirmed root requests
without selection evidence conservatively retain an obligation during recovery.

If the obligation write fails, publication completion fails. A transaction-bearing
queued job retains its immutable request and is recovered from the same confirmed
transaction before it can become terminal; it is not admitted for another send.
A synchronous caller receives `ConfirmedCatalogObligationErrorV1`. It retains
the immutable canonical seal, confirmed transaction identity and an owned
`retryInput` for `observeRfc64ConfirmedVmV1`. That retry performs no transaction
submission. The caller must retain this evidence for manual recovery; this does
not provide an automatic synchronous recovery journal.

The new reader accepts existing version-1 records with their original strict
policy-scope fence. Version-2 records survive restart and later edits that replace
the active/recovery seal slots. An older binary cannot read version-2 records;
finish pending obligations with this version before downgrading. Pending age
remains measured from this process's observation, rather than from a persisted
creation timestamp.

Catalog-enabled root publication validates the immutable graph ID and assertion
coordinate before synchronous submission or queue admission/execution. Catalog
coordinates must be NFC and fit the protocol's 256 UTF-8 byte bound; identities
are rejected, never normalized or renamed. Catalog-excluded publication retains
its existing named-asset rules. A previously confirmed incompatible identity
cannot be retroactively admitted or repaired by changing its name. Such existing
transactions must retain their original evidence for explicit operator recovery.
## Capacity limits

These limits apply to the current catalog format. When one is reached, the
node reports it as described below.

- **Rows of one author catalog: 1,024 per author per graph.** An author's
  catalog for one graph is one signed bucket of at most 1,024 rows. When a new
  asset finds its author's catalog full, its placement is refused once with the
  diagnostic kind `catalog_full`, parked, and attempted again when a row is
  free. In every other graph the share-time projection of an inventory with
  more than 1,024 shares with public content keeps the assets the catalog
  holds, with their newer versions, and gives free rows to the shares that have
  waited longest; the later ones wait. A share that waits never takes the row
  of a listed one, also while that one is being revised. When a listed share
  has expired, the next projection takes all expired ones out of the inventory,
  up to 100 under one signature. Each version of a catalog adds, changes or
  removes one row and signs the whole catalog again. New assets go first, but
  every fourth version takes a newer version of a listed asset if one waits,
  and every eighth a removal. So a burst of hundreds of shares reaches the
  members over many minutes, and a newer version need not wait for its end.
  The assets of one version have at most 64 MiB together. When a new asset has
  no room beside rows that are about to leave or to get smaller, those go first.
  Shares that would take a version above that limit wait, the newest first out.
  A large share can be passed by smaller, newer ones, and waits for as long as
  those leave no room for it.
  A share that cannot be listed is left out, and the others are listed: one
  whose seal or content is gone or damaged on the author's node, one of which
  the catalog or the published record has another version, and one of more than
  8 MiB. If the catalog holds a row of that asset, the row stays. The log line
  `catalog_share_left_out` names the graph, the author, the asset (`kaUal` and
  `name`), the `reason` (`seal`, `content`, `version-conflict`, `too-large` or
  `invalid`) and what the author can do, once for each content of a share and
  after half a minute at the earliest. Sharing the asset again lists it at once.
  While shares are left out or wait, the node looks again by itself: without a
  change after a minute, then after twice the time each, up to an hour. So a
  waiting share is listed once there is room for it, and
  `catalog_share_listed_again` says when a named share is listed. When the store is busy, slow or down, nothing is left out:
  the whole attempt fails with `catalog_repair_failed` and is repeated.
  Nothing leaves the catalog of a registered private graph. There a share that
  cannot be listed still holds up the author's catalog, and an inventory
  with too many shares is refused as a whole: the catalog keeps its last
  head, and the refused projection takes the expired shares out at most once
  an hour. An inventory in pages, which only such a graph has, does not do
  this, and counts shares with private content only as well. The log line
  `catalog_full` names the graph, the author, the author's number of rows, how
  many shares wait (`waitingShares`) or what was refused (`refused`), the size
  limit (`byteCap`) when shares wait for it, and what frees a row, at most once
  an hour.
  `rfc64Catalog.authorCatalogCapacity` in the node status counts the scopes at
  the limit (`scopesAtCap`) and the parked placements (`parkedPlacements`).
  Private placement failure diagnostics retain the `catalog_full` count and
  failure age while capacity parking owns retries. They add no generic cooldown
  that could delay placement when a row becomes free.
  Publishing itself is not refused: the asset is finalized as usual and only
  its catalog row waits. On a private graph registered on chain, a node that
  applies the graph's catalogs (see the 818 limit below) refuses an author's
  head while one of the author's finalized assets has no row in it and the node
  does not hold its finalized version either, so a full catalog can stop that
  author's lane on such nodes (completion reason `no-authorized-provider`).
- **Authors with a catalog in one graph: 64.** A node tracks the catalog heads
  of at most 64 authors per graph. Catalog replay, which a node uses to catch
  up on a graph's catalog heads from its peers, covers at most 64 heads per
  graph: above that a node does not serve the graph's replay, and a node
  replaying the graph counts the replay as failed. Keep the number of authors
  who share into one graph at 64 or fewer.
- **Assets of one private graph registered on chain: 818, all authors
  together, for nodes that apply the graph's catalogs.** A node applies author
  catalogs for a private graph itself when the graph is selected in its
  `rfc64Catalog` configuration with `accessPolicyAuthority` (see the operator
  shape above). Before such a node applies an author's catalog head, it checks
  the head against the graph's whole on-chain inventory, read at one finalized
  block within a fixed read budget. That budget covers 818 assets. A graph with
  catalog rows newer than a version that another owner signed reaches it a few
  assets earlier, because the node also reads who owns those assets. Above it the
  node refuses the head, does not materialize it, and reports the graph's
  catalog targets in `rfc64Catalog.privateRecovery` as `known-incomplete` with
  the completion reason `chain-inventory-limit` (counted per outcome in
  `outcomeCounts`). A member on the default configuration receives a private
  graph on the legacy member lane and does not run this check, and the
  graph's authors are not affected. Keep private on-chain graphs that such
  nodes verify below this size, or split their content across graphs.
- **An author's local signed inventory holds up to 100,000 rows and 64 MiB of
  canonical row data per graph and author lane.** The node stores each row
  individually and signs a head over the complete ordered set. Inventories up
  to 8 MiB keep the original v1 head and wire encoding. Above that size, the
  node signs a local v2 head linked to the previous head. Every share reads and
  hashes the author's complete set, so it takes longer as the set grows.
  In a registered private graph, assets never leave the inventory, so instead
  the node moves it to pages once it would pass 8 MiB. A paged inventory holds
  up to 1,000,000 rows, and a share reads and writes only the pages on its own
  path (see [Private share inventories](run-node.md#private-share-inventories)).
  Catalog objects sent to peers keep their existing limits, including the
  1,024-row catalog bucket. A v1-only node cannot open the larger local head,
  so plan downgrades before the first such write. A share job with a mandatory
  inventory handoff can reach Shared Working Memory before a capacity error
  (`SWM_INVENTORY_TOO_LARGE`). Keep the original job and verify its handoff
  before treating it as successfully shared.
