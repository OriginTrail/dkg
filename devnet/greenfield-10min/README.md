# Greenfield devnet gate (~10 min)

Validates **publish → update (owner seal) → staking → random sampling** on a live 6-node devnet.

## Prerequisites

```bash
pnpm run build
./scripts/devnet.sh clean
./scripts/devnet.sh start 6
```

Optional: seed extra stake/publishes for UI work:

```bash
node devnet/_bootstrap/bootstrap.cjs
```

## Run

```bash
pnpm test:devnet:greenfield-10min
```

Tune RS wait (default 150s):

```bash
RS_TIMEOUT=180 pnpm test:devnet:greenfield-10min
```

Node 3 runs on Blazegraph only when Docker answers. Without it phase 2 prints
`NOT RUN on Blazegraph`; set `DEVNET_REQUIRE_ALL_BACKENDS=1` to make that a failure.

## Phases

| Phase | What | Budget |
|-------|------|--------|
| 1 | `dkg ka create --share` + `dkg ka publish` one KA from node 1 and one from node 3 into `devnet-test`; each is readable on both nodes, in the verifiable-memory view and in the default query | ~2 min |
| 2 | `POST /api/update` with `precomputedUpdateAttestation` for each; UAL stable, merkle rotates, and both nodes answer with the new value only | ~2 min |
| 3 | `DKGStakingConvictionNFT.createConviction` → `withdraw` | ~4 min |
| 4 | Poll `/api/random-sampling/status` until proof + `RandomSamplingStorage.solved` | ~2.5 min |

Related: `pnpm test:devnet:v10-e2e` (RS-first ordering, no greenfield update seal).
