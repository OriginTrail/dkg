# Devnet scenario: V10 Random Sampling operational-wallet rotation

End-to-end check, against a **live devnet**, that a core signs its Random
Sampling writes (`createChallenge` / `submitProof`) with its **registered**
operational wallets in turn instead of pinning wallet #0.

The selection logic is unit-tested in
`packages/chain/test/evm-adapter.unit.test.ts`. This suite shows what a unit
test can't reach: the deployed contracts, the real prover loop and a node with
several wallets.

## What the node promises

Round robin (`selectSigner` and `nextRandomSamplingSigner` in
`packages/chain/src/evm-adapter-base.ts`): each write goes to the wallet that
follows, in the node's own order, the one used last. A wallet is passed over
when it isn't registered for the node, has no gas, or still has another write
under way. All writes of the node share one cursor, so the turn is exact
between two Random Sampling writes with no other write in between; only such
pairs are compared. They don't show that every wallet takes part, so the writes
of each wallet are counted too.

## What it asserts

1. Over at least three proof periods, every Random Sampling transaction of
   node 1 comes from one of its operational wallets, that wallet belongs to the
   node's identity on chain at that block, and it is the next one in turn. Every
   wallet has its turn at least twice.
2. A wallet that is taken off the identity on chain (`Identity.removeKey`,
   without telling the node) signs nothing more. The node goes on proving, and
   the other wallets go on in turn.
3. Put back through `POST /api/operational-wallets`, the wallet takes its turns
   again: it signs at least one write, and so does every other wallet. If a test
   fails in between, the suite still puts it back.

There is no skip: the suite passes or it fails.

## How it gets its proofs

Node 2 publishes a small public asset into `devnet-test`, so that a challenge
can be drawn on a fresh network too. As soon as node 1 has proved a period, the
suite mines the chain to the next one, one `evm_mine` per block and at least one
second of chain time each. The chain's clock therefore runs a few minutes ahead
afterwards, far less than an epoch.

## Run

```bash
./scripts/devnet.sh clean
./scripts/devnet.sh start 6
pnpm test:devnet:v10-rs-wallet-rotation
```

The devnet has to give each node at least three operational wallets, which is
its default (`NUM_OP_WALLETS` in `scripts/devnet.sh`). Expect a few minutes.
