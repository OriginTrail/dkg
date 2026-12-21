# OT-RFC-76 contract upgrade with the existing nOS node

The contracts can go first. Schedule a short registration and signing pause
for each network. The existing nOS release needs **two address changes and a
new custody policy reference** at the switch. Keep its DKG image pinned to
the legacy client (DKG v10.1.0, `38684f46b3`) with automatic updates off.
The DKG node release and the ContextGraphs contract have separate versions.

The legacy client calls `createContextGraph` (`0x73e9ea27`) with the node-held
author on the participant roster. For a curated graph with a sponsor, the
new facade lists the creator and the creation roster as publishers. The
sponsor ID is used for the deposit waiver. The ID stored on a new graph and
emitted in its creation event is zero. Keep the account and payer association
in Commerce. Never infer tenancy from that zero or from shared PCA membership.

## Before switching the Hub

1. Rehearse on Base Sepolia (84532) before Base (8453). Record the network,
   approved Hub, old and proposed contract addresses, current policy reference
   and node image for that environment. Check that the worker and Commerce
   use the same chain. Keep the settings for the two networks separate.
2. Check existing curated graphs against Commerce's account and wallet records.
   The initial list contains the owner and roster, capped at 64 unique addresses.
   Confirm the node author will be included and every listed address is meant
   to author. Review any truncation, shared wallets or read-only participants
   before proceeding. For missing authors, prepare the audited graph/address
   pairs in `deployments/<network>_ot_rfc_76_extra_publishers.json` for
   [step 051](../deploy/active/051_deploy_context_graphs.ts). Include all
   extras for each graph in that one call. Only a legacy curated graph
   without a stored list can receive extras. After the list is written,
   changes require the graph owner. Check capacity.
   A legacy create above the cap reverts.
3. Pause launches, registrations and new signing requests. Drain signed
   transactions and let the worker report their receipts. Finish pending
   rotations and rebinds first. Keep rotation workflows that call
   `updatePublishAuthority` with a nonzero PCA ID disabled throughout the
   compatibility period. The upgraded facade rejects that call.
4. Stage the approved deployment and configuration changes. In the first
   upgrade run, mark ContextGraphs for redeployment (`"deployed": false`)
   and deploy ContextGraphPublisherStorage with it. The same Hub batch must
   initialize the new facade, reinitialize KnowledgeAssetsLifecycle (KAL)
   and apply any approved extra authors. Keep ContextGraphStorage in place.

### Limit the legacy registration roster and payer pool

For **new** registrations through the old selector, include only intended
authors on the creation roster. For the standard nOS case this is one
node-held key. Confirm the creator wallet may also author. Add each reader
after registration with the owner-authorized `addParticipantAgent` call
and verify that the reader cannot author. A legacy creator that must supply
read-only participants at creation needs the explicit-publisher client first.

Verify the wallets returned for each job by `C10.jobPublishers` against its
approved billing account. Every wallet in the automatic signer pool must be
allowed to pay for that job. A new graph's sponsor ID waives the deposit
only. KAL can charge another sender's PCA or liquid TRAC. On a node with
multiple billing accounts, isolate the job's signer pool or use an explicit
`publisherAddress` where supported by the chain adapter. Hold publishing if
neither is possible. Check the actual sender and PCA debit in the rehearsal.

### Keep read-only participants out of the initial publisher list

RFC §7.2 makes the owner and roster eligible **as soon as the Hub switches**.
Waiting for a fill batch or removing a publisher afterwards leaves an interval
during which that key can author. The extras file can only add keys.

If a roster member must remain read-only, arrange an approved read interruption
with the graph owner. Record the roster, remove that key through the authorized
pre-upgrade roster workflow, and verify the final on-chain roster before the
switch. Also exclude it from the extras file. After activation the NFT owner
can restore read access with `addParticipantAgent`. The facade writes the old
list before adding the reader. Verify `getParticipantAgents` includes the key
and `isAuthorizedAuthor` returns false. Check access and key rotation on the
node. If the reader is the owner, or uninterrupted read access is required,
stop and resolve the graph's migration with its owner before switching.

### Run the complete deployment

From `packages/evm-module`, use the full deployment without `--tags`. Select
the approved Hardhat network (`base_sepolia_v10` for rehearsal or
`base_mainnet` for Base). Review the entire deployment file first. This
command can deploy contracts and submit the Hub transaction when the
deployer has authority. Use the normal approval and signing process.

```sh
pnpm exec hardhat deploy --network "$NETWORK" --config hardhat.node.config.ts
```

Before deploying, rehearse the complete Hub transaction on a fork of this
network. Include every contract and initializer in the planned deployment.
Confirm its gas estimate plus margin fits both the block and transaction
limits. Step 000a rejects extras whose list storage writes alone exceed
16,777,216 gas. Its lower bound cannot account for the rest of the batch.
If the switch does not fit, stop and revise the plan with the affected
owners. Do not defer an approved author silently to a later fill.

Step 000a checks the extras and carries their encoded calls into 051.
Tagged deployments omit both 000a and 998. Step 050a refuses to stage a
new list store in that case. Check the decoded batch for storage and facade
registration, facade and KAL initialization, and the audited extra authors.
For a deployer without Hub authority, retain the printed 998 transaction for
the authorized signer. Confirm it has mined before updating nOS.

### If the deployment stops before activation

Step 050a checks the live Hub before deploying the publisher store. A missing
or different local address for an existing Hub store must be reconciled with
the approved deployment. Never redeploy the store to resolve this error.
If the file records a store that the Hub does not yet know, check whether
the original 998 transaction is pending, failed or still awaiting signatures.
If a batch was prepared, recover and review that batch, including both
registrations, both initializations and the audited extra authors. Do not
resubmit while a transaction or signature request is outstanding.

If the process stopped after recording the store and **before preparing
998**, keep signing paused. Confirm the Hub still points to the approved
old facade and has no publisher store. Verify the staged addresses against
the deployment receipts, including the chain, deployer and creation blocks.
Check the audited extras file, deployment file, compiler artifacts and any
other steps against the original approved run. This recovery covers only
the store and facade. Reconcile any other staged contracts separately.

Only after confirming that no prior batch was prepared or sent, set
`STAGED_STORE` to the approved address from the store deployment receipt
and run the full deployment with this one-command override.

```sh
RFC76_RESUME_STORE="$STAGED_STORE" pnpm exec hardhat deploy --network "$NETWORK" --config hardhat.node.config.ts
```

The preflight checks the store address, runtime bytecode and Hub binding.
It reuses a matching staged facade if present, otherwise 051 deploys it.
It rechecks the audited extras and rebuilds the Hub transaction. Stop on
any mismatch. Do not flip the store's deployment flag or leave the override
in the environment.

## Verify the switch and update nOS

Use the approved RPC and Hub for this environment. These checks are read-only.
Compare the results with the reviewed deployment before changing any signing
destination. Stop on a mismatch.

```sh
cast chain-id --rpc-url "$RPC_URL"
hub_contract() {
  cast call "$HUB_ADDRESS" 'getContractAddress(string)(address)' "$1" --rpc-url "$RPC_URL"
}
CG=$(hub_contract ContextGraphs)
KAL=$(hub_contract KnowledgeAssetsLifecycle)
LISTS=$(hub_contract ContextGraphPublisherStorage)
STORAGE=$(cast call "$HUB_ADDRESS" 'getAssetStorageAddress(string)(address)' ContextGraphStorage --rpc-url "$RPC_URL")
printf 'ContextGraphs=%s\nKAL=%s\nLists=%s\nStorage=%s\n' "$CG" "$KAL" "$LISTS" "$STORAGE"
cast call "$CG" 'version()(string)' --rpc-url "$RPC_URL"                  # 10.1.0
cast call "$KAL" 'contextGraphs()(address)' --rpc-url "$RPC_URL"         # CG
cast call "$CG" 'contextGraphPublisherStorage()(address)' --rpc-url "$RPC_URL"  # LISTS
cast call "$CG" 'contextGraphStorage()(address)' --rpc-url "$RPC_URL"    # STORAGE
```

Apply the following changes in order to the managed configuration and the
running hosts. Use the checksummed **new ContextGraphs facade** address for
`$CG`. Substitute actual values in the files. Systemd does not expand shell
variables in environment files.

| Host and file | Field | New value |
| --- | --- | --- |
| Commerce, `/etc/nos-v1/commerce.config.json` | `custody.contextGraphs.address` | `$CG`. Preserve `perAccountMaximum`, `allowPrivate` and the other custody limits. |
| Chain worker, `/etc/nos-v1/custody-worker.env` | `NOS_CUSTODY_WORKER_CONTEXT_GRAPHS_ADDRESS` | `$CG`. Set an explicit override even if the old release used its built-in default. |
| Every runner, `/etc/nos-v1/runner.env` | `NOS_RUNNER_CUSTODY_POLICY_JSON` | The complete new `custody.policyRef` from Commerce **after** its restart, as shown below. |

For this facade-only replacement, keep the existing Hub, chain ID, KAL,
PCA contracts, wallets and `NOS_CUSTODY_WORKER_CONTEXT_GRAPH_STORAGE_ADDRESS`.
The worker reads the creation event from the original asset storage. If
other contracts also change, reconcile their pins separately before resuming.

Restart `nos-v1-commerce.service` on the Commerce host. Once it is healthy,
generate the exact runner environment line there with the following command.

```sh
curl -fsS http://127.0.0.1:4321/kit/status |
  jq -er '.custody.policyRef
    | select((.id | type == "string" and length > 0) and
             (.digest | test("^sha256:[0-9a-f]{64}$")))
    | "NOS_RUNNER_CUSTODY_POLICY_JSON=" + (tojson | tojson)'
```

Require a valid result. The address is part of the policy digest. Replace
the existing line on **every** runner, including hosts serving existing jobs.
For Ansible-managed runners, rerender the node host template from the fresh
Commerce status. It reads `nos_node_host_policy_ref` and applies the same
systemd quoting. Preserve any other environment entries and file permissions.
Restart `nos-v1-custody-worker.service` on the worker and
`nos-v1-runner.service` on each runner. Check service health and one full
worker pass against the Hub. A running service alone cannot prove that its
policy matches.

## Verify before reopening

* Check an existing job and a fresh launch. Confirm custody signs with the
  current policy. Signing errors do not refresh a stale job policy. Hold
  affected jobs if their recorded policy differs. Investigate `policy_changed`
  against the Commerce reference, `destination` against the facade pin, and
  `HubMismatch` against the worker's chain and contract overrides.
* With an approved test account and available waiver quota, register a public
  curated graph and, where already enabled, a private curated graph. Check
  the sender is a registered PCA wallet, metadata batch is zero, the author
  is in the roster and the selector is `0x73e9ea27`. Confirm the worker
  settles the storage's `ContextGraphCreated` receipt for the right account.
  With a nonzero deposit, check the waiver counter advanced and escrow stayed
  zero. For a one-author roster, `getPublishers(id)` should return the creator
  and that author. Publish a KA from the node-held author and verify the PCA
  paid. An unlisted wallet on that PCA must fail as author.
* Review the [fill script](fill-context-graph-publishers.ts) with
  `FILL_PRINT=1` first. Have the Hub operator complete the bounded batches,
  verify existing graph publishers, then use `FILL_CLOSE=1` to close the
  fill permanently. Verify an existing graph still accepts its node author.
* If checks fail, keep signing paused and reconcile the Hub, pins, policy
  and receipts. Restore old pins only if the Hub still points to the old
  deployment. Never broaden custody's destination or selector allowlist to
  get past a failed check.

## Later nOS upgrade

Keep the legacy node image until nOS custody supports
`createContextGraphWithPublishers` (`0x0d78c1a8`) and validates the explicit
author list and sponsor. The newer DKG node selects that method on the
upgraded facade even when the caller omitted publishers. Deploy compatible
custody and runner code before changing the image. Retire PCA rebinding and
use the graph owner to reconcile legacy publisher lists with intended
authors. Later roster changes alone do not change publisher rights.

The [contract regression tests](../test/v10-cg-publisher-list.test.ts)
exercise the legacy wire format, receipt, waiver and paid publish locally.
They do not start nOS services or replace the environment checks above.
