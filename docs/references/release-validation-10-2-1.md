---
status: current
version: v10
audience: human+agent
doc_type: reference
---

# DKG 10.2.1 validation

These checks ran on 18 December 2026. The source links use the commits for [v10.2.1](https://github.com/OriginTrail/dkg/tree/f36eba97989b55219a60ed1b510e6c324b56aa7b) and [v10.1.4](https://github.com/OriginTrail/dkg/tree/9819e304f94afda87c53e93cc61c68b010041017). The runs used temporary node homes and local test data.

## Graph Computer

The [first Program walkthrough](../build/graph-computer.md) ran in Chrome against the dashboard shipped with [DKG 10.2.1](https://www.npmjs.com/package/@origintrail-official/dkg/v/10.2.1) on Node.js 26.15.0. Playwright drove the editor on a loopback Edge Node with embedded Oxigraph, the semantic runtime enabled and a mock chain. The browser used the packaged daemon, compiler and executor. No external tools, peer calls or payments were involved.

The operator created a local Context Graph and registered a custodial agent. The editor initially had no selectable agent. After registration, the operator selected that agent as the sole caller.

| Check | Observation |
| --- | --- |
| Save | The editor showed **Source saved** and kept **Run Program** disabled. |
| Approve | The binding request returned HTTP 201. Execution became available. |
| Execute | The dashboard displayed `12`. The daemon returned HTTP 200 with `outputs: ["12"]`, `persisted: true`, `executionLayer: "wm"` and a successful trace with no child or tool calls. |
| Read back | **Retry same invocation** returned HTTP 200 with the same execution IRI, invocation ID, binding digest, trace and output. |

The receipt read back was `urn:sr:execution:8ef2348f-a5cf-488d-b7a9-d98cb163faa1`. In an earlier run **Open execution** showed a resource with no details. The retry checked the completed receipt directly through the [execution handler](https://github.com/OriginTrail/dkg/blob/f36eba97989b55219a60ed1b510e6c324b56aa7b/packages/cli/src/semantic-runtime-typescript-execution.ts#L171-L182).

The [editor source](https://github.com/OriginTrail/dkg/blob/f36eba97989b55219a60ed1b510e6c324b56aa7b/packages/node-ui/src/ui/components/Programs/ProgramEditor.tsx), [runtime requirements](https://github.com/OriginTrail/dkg/blob/f36eba97989b55219a60ed1b510e6c324b56aa7b/packages/semantic-runtime/src/runtime-support.ts) and [SDK reference](https://github.com/OriginTrail/dkg/blob/f36eba97989b55219a60ed1b510e6c324b56aa7b/packages/graph-computer/README.md) describe the released components. The run covered local execution only.

## Marketplace status

The [10.2.1 CLI](https://github.com/OriginTrail/dkg/blob/f36eba97989b55219a60ed1b510e6c324b56aa7b/packages/cli/src/commands/marketplace.ts) and [status route](https://github.com/OriginTrail/dkg/blob/f36eba97989b55219a60ed1b510e6c324b56aa7b/packages/cli/src/daemon/routes/marketplace-status.ts) support the [testnet inspection guide](../use-dkg/marketplace.md). The installed CLI exposed help for status, catalog, plan display and schedule, seller readiness, offerings and earnings. This check did not exercise a live seller or settle a testnet payment.

## Marketplace rollback

**The first 10.1.4 renewal funded epoch 1 even though 10.2.1 scheduled the plan for epoch 2.** The buyer paid 50 test TRAC from its wallet. This was a local Hardhat run on chain 31337 with no public network funds.

The check used the [Marketplace plan fixture](https://github.com/OriginTrail/dkg/blob/f36eba97989b55219a60ed1b510e6c324b56aa7b/packages/cli/test/marketplace-plan-changes.evm.test.ts) and the released CLI, chain and Marketplace packages for each version. Both buyers used the same [testnet-canary contracts](https://github.com/OriginTrail/dkg/tree/c4ad03e3a6763a2abaa06124bb1877d7412f4fd6/packages/evm-module/contracts) deployed locally. Only the buyer software changed versions. The check exercised the plan route, rollback store preparation and buyer startup directly. It did not replace a global installation or run the interactive rollback command.

1. Deploy the fixture contracts and fund the test buyer. Use a single temporary node home for both versions. Enable buying, set `prefundLeadMinutes` to 10 and `tickSeconds` to 300, and select the funded operational wallet.
2. In epoch 1, submit a wallet-funded plan through the 10.2.1 `POST /api/marketplace/plan/changes` route. Set `fromEpoch` to `"next"`, `renew` to `true` and `renewUntilEpoch` to 3. Allocate 50 TRAC to one inference service. Omit `addNow`.
3. Run a renewal and stop the buyer. Confirm the route returned `fromEpoch: 2`. With the same home, run the 10.2.1 [rollback store checks and preparation](https://github.com/OriginTrail/dkg/blob/f36eba97989b55219a60ed1b510e6c324b56aa7b/packages/cli/src/update/rollback-stores.ts) targeting 10.1.4.
4. Start the [10.1.4 daemon buyer](https://github.com/OriginTrail/dkg/blob/9819e304f94afda87c53e93cc61c68b010041017/packages/cli/src/daemon/marketplace-buyer.ts) in epoch 1 with the same wallet and configuration. Wait for its immediate first renewal, then read both subscriptions and the wallet balance from the contracts.

| Observation | Wallet balance in test TRAC | Epoch 1 subscription | Epoch 2 subscription |
| --- | ---: | --- | --- |
| Before saving | 10,500,000 | — | — |
| After the 10.2.1 renewal | 10,500,000 | None | None |
| After the first 10.1.4 renewal | 10,499,950 | 50 TRAC | None |

A second run repeated the rollback with `marketplace.enabled` set to `false` before starting 10.1.4. The buyer stayed off, the wallet balance was unchanged and no subscription appeared. Enabling buying in that same home and starting the buyer again funded epoch 1 for 50 test TRAC.

At plan creation, 2,591,907 seconds remained in the 2,592,000-second epoch. The [10.1.4 renewal rule](https://github.com/OriginTrail/dkg/blob/9819e304f94afda87c53e93cc61c68b010041017/packages/marketplace/src/buyer.ts#L73-L77) permits funding the running epoch when at least 15 minutes and at least one quarter of the epoch remain. This check covered an eligible renewal with no existing subscription. See [rollback precautions](../use-dkg/updates-and-rollback.md#moving-to-102).
