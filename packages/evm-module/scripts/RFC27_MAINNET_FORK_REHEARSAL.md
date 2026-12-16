# Mainnet deploy rehearsal on a local anvil fork (Base, then Gnosis)

This rehearses a mainnet deploy of the marketplace contracts (OT-RFC-27) with the repository's own deploy pipeline,
with every write going to a local anvil fork:
- a new ParametersStorage, with the marketplace settings moved into it;
- the new marketplace contracts;
- PublishingConviction, StakingV10 and StakingKPI replaced;
- step 998's Hub transaction, and the activation at the current epoch, both sent as the impersonated Hub owner.

The upstream RPC is only ever read, and only by anvil. No key is read anywhere.

Tooling:
- `scripts/rfc27-mainnet-fork.config.ts`: the deploy pipeline, pointed at the fork. Its guard refuses anything else.
- `scripts/rfc27-mainnet-fork-hub.sh`: the Hub owner's two transactions, through cast.
- `scripts/rfc27-mainnet-fork-checks.sh`: the reads that decide the rehearsal.
- The phases of `scripts/rfc27-testnet-fork-rehearsal.ts`. With `RFC27_FORK_OF_MAINNET=1` and `RFC27_NETWORK` set
  they run on a local fork of that mainnet, and `PHASE=hub` takes `ACTIVATION=current`.

anvil's development keys are public, so on a live chain their accounts may carry an EIP-7702 delegation someone set.
Every phase clears that code from them on the fork first (`Fork.clearDelegations`), so each signs as a plain account of
its key.

## Before the first run

1. From the repository root, at the commit to deploy: `pnpm install --frozen-lockfile`.
2. From `packages/evm-module`, confirm that `deployments/parameters.json` "mainnet" holds:
   - the marketplace fields of ParametersStorage: λ 5000, items 256, groups 32, budgets 16, old-account cap 0, lead 1;
   - `overrides.gnosis_mainnet.ParametersStorage.minimumRequiredSignatures` = 3;
   - every other ParametersStorage value that differs from the constructor defaults.
3. Set `EXPECT_VERSIONS` for the checks to the versions this commit deploys, for example
   `PublishingConviction=10.5.0,ServiceSubscriptions=1.6.0`.
4. Run the commands below in bash (zsh does not split `$PHASES` and `$RUN` into words), each under
   `env -i PATH="$PATH" HOME="$HOME" …`, so no `RPC_*`, `EVM_PRIVATE_KEY_*` or `MNEMONIC*` variable reaches it. The
   config ignores them anyway.

## Per chain: Base first, then Gnosis

```sh
cd packages/evm-module
NET=base_mainnet;   UP=https://mainnet.base.org        # Gnosis: NET=gnosis_mainnet; UP=https://rpc.gnosischain.com
SELLERS=62,61     # Gnosis: SELLERS=71,65. Two Core Nodes that scored in recent epochs, by identity id: check first.
ACCOUNT=<id>      # a Conviction Account the live PublishingConviction scheduled, for step 2
OUT=cache/rfc27-mainnet-fork/$NET; mkdir -p $OUT
B=$(( $(cast block-number -r $UP) - 20 )); echo "fork block $B" | tee $OUT/fork-block.txt
RUN="npx hardhat run scripts/rfc27-testnet-fork-rehearsal.ts --network $NET --config scripts/rfc27-mainnet-fork.config.ts"
PHASES="RFC27_FORK_OF_MAINNET=1 RFC27_NETWORK=$NET REHEARSAL_DIR=$OUT"

# 1. the fork: public RPC, a pinned block 20 behind the head, local only
anvil --fork-url $UP --fork-block-number $B --host 127.0.0.1 --port 8545 \
  --retries 10 --fork-retry-backoff 2000 --timeout 60000 > $OUT/anvil.log 2>&1 &
echo $! > $OUT/anvil.pid; sleep 5; cast client -r http://127.0.0.1:8545

# 2. before the deploy: the live contracts, inside a snapshot that is reverted,
#    and the nodes' operational keys, which the cycle phase reads.
env -i PATH="$PATH" HOME="$HOME" $PHASES SCHEDULED_ACCOUNT=$ACCOUNT PHASE=pre $RUN

# 3. the real deploy pipeline, on the fork. REDEPLOY marks ParametersStorage
#    not deployed in the scratch copy; the tracked files already mark the three
#    replaced contracts. 998 prints the Hub owner transaction, since anvil's
#    account isn't the Hub owner.
env -i PATH="$PATH" HOME="$HOME" REHEARSAL_DIR=$OUT REDEPLOY=ParametersStorage \
  npx hardhat deploy --network $NET --config scripts/rfc27-mainnet-fork.config.ts 2>&1 | tee $OUT/deploy.log

# 4. the Hub owner's two transactions: 998, then the activation at the current epoch
env -i PATH="$PATH" HOME="$HOME" scripts/rfc27-mainnet-fork-hub.sh $NET $OUT/deploy.log | tee $OUT/hub.txt
#    Or, in place of step 4, the rehearsal's own hub phase. It adds the guard
#    checks, the smallest gas limits and the Hub's contract order:
# env -i PATH="$PATH" HOME="$HOME" $PHASES ACTIVATION=current DEPLOY_LOG=$OUT/deploy.log PHASE=hub $RUN

# 5. the checks: must end "0 failed"
env -i PATH="$PATH" HOME="$HOME" EXPECT_VERSIONS="$EXPECT_VERSIONS" scripts/rfc27-mainnet-fork-checks.sh $NET | tee $OUT/checks.txt

# 6. optional, and only after the hub phase in place of step 4: the pause
#    switch, then one marketplace cycle. Best effort on a mainnet fork; a
#    failure here needs reading before it counts against the contracts. Both
#    take SELLERS (without it, Base Sepolia's nodes 3 and 1). The cycle's
#    withdrawal takes the first seller's smallest position; if its lock has not
#    ended, StakingV10 refuses it with LockStillActive, as it should.
# env -i PATH="$PATH" HOME="$HOME" $PHASES SELLERS=$SELLERS PHASE=switch $RUN
# env -i PATH="$PATH" HOME="$HOME" $PHASES SELLERS=$SELLERS PHASE=cycle $RUN

# 7. stop this anvil, by its PID
kill $(cat $OUT/anvil.pid)
```

Before the real deploy, run steps 1 to 5 again at a fresh block.

## What each step proves

- **Step 3: the deploy pipeline, as the real deploy runs it.**
  - It runs on the chain's current state with the commit's parameters.json "mainnet".
  - Step 000 accepts the set of contracts.
  - Every contract deploys.
  - The printed Hub transaction registers, re-initializes and parameterizes everything in one transaction.
- **Step 4: the Hub transaction and activation work on mainnet state.**
  - The Hub transaction goes through from the real Hub owner, under 2^24 gas, on top of mainnet's real state.
  - The activation at the current epoch is accepted right after it.
  - The script prints the gas each one used; set the real transaction's limit from those figures.
- **Check 1: nothing changed except what was meant to.**
  - The ParametersStorage swap carried every one of the 17 live values over unchanged, so no other protocol setting
    moved.
- **Check 2: quorum and treasury.**
  - Base keeps quorum 2 and Gnosis keeps 3.
  - No treasury is set, so the purchase fee is 0.
- **Check 3:** the marketplace settings live in ParametersStorage with the values parameters.json sets.
- **Check 4:** every cached reader, ContextGraphs included, now reads the new ParametersStorage. None is left on the
  old one.
- **Check 5: nodes of the previous release work against the new contracts without an update.** Their views answer
  the same values.
- **Check 6:** the marketplace is open now, and not paused.
- **Check 7:** the old contracts are out of the Hub. The contracts the marketplace runs on are all in the Hub and
  answer `version()`, at the intended versions.
- **Step 6:** the pause switch, and a full buy, serve, settle and claim cycle on mainnet state. Best effort. Each claim
  is checked against what StakingV10 pays, a lock's multiplier included until the lock expires.
