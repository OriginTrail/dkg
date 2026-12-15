# Mainnet deploy rehearsal on a local anvil fork (Base, then Gnosis)

This rehearses tonight's mainnet contract deploy, with every write going to a local anvil fork:
- a new ParametersStorage, with the marketplace settings moved into it;
- the 8 new marketplace contracts;
- PublishingConviction, StakingV10 and StakingKPI replaced;
- step 998's Hub transaction, and the activation at the current epoch, both sent as the impersonated Hub owner.

The upstream RPC is only ever read, and only by anvil. No key is read anywhere.

Tooling:
- `scripts/rfc27-mainnet-fork.config.ts`: the deploy pipeline, pointed at the fork. Its guard refuses anything else.
- `scripts/rfc27-mainnet-fork-hub.sh`: the Hub owner's two transactions, through cast.
- `scripts/rfc27-mainnet-fork-checks.sh`: the reads that decide the rehearsal.
- Optional: the existing rehearsal phases. With `RFC27_FORK_OF_MAINNET=1` they run on a mainnet fork. Their guard and context gain that switch, and `PHASE=hub` gains `ACTIVATION=current`.

## Before the first run

1. Wait for the contracts branch to build. Then make a worktree at its head and bring this tooling onto it:

   ```sh
   cd /Users/aleatoric/dkg-src
   git worktree add .claude/worktrees/mainnet-rehearsal-run <contracts-branch-head>
   cd .claude/worktrees/mainnet-rehearsal-run
   git cherry-pick <tooling commit> <phases commit>    # from rehearsal/mainnet-fork-20261215
   pnpm install --frozen-lockfile
   ```

2. Take the heavy-work lock. The deploy compiles; anvil and hardhat load the machine.
3. From `packages/evm-module`, confirm the branch's `deployments/parameters.json` "mainnet" holds:
   - the new ParametersStorage fields: λ 5000, items 256, groups 32, budgets 16, old-account cap 0, lead 1;
   - `overrides.gnosis_mainnet.ParametersStorage.minimumRequiredSignatures` = 3;
   - every other ParametersStorage value that differs from the new constructor defaults.
4. Open `scripts/rfc27-mainnet-fork-checks.sh` and set, in its ADJUST block:
   - the new getter names;
   - any new ParametersStorage reader;
   - `EXPECT_VERSIONS`.

   The defaults guess the obvious names; each check takes the first candidate that answers.
5. Every command below runs under `env -i PATH="$PATH" HOME="$HOME" …`, so no `RPC_*`, `EVM_PRIVATE_KEY_*` or `MNEMONIC*` variable reaches it. The config ignores them anyway.

## Per chain: Base first, then Gnosis

```sh
cd packages/evm-module
NET=base_mainnet;   UP=https://mainnet.base.org        # Gnosis: NET=gnosis_mainnet; UP=https://rpc.gnosischain.com
SELLERS=62,61                                         # Gnosis: SELLERS=71,65 (scored Cores, read 15 Dec)
OUT=cache/rfc27-mainnet-fork/$NET; mkdir -p $OUT
B=$(( $(cast block-number -r $UP) - 20 )); echo "fork block $B" | tee $OUT/fork-block.txt

# 1. the fork: public RPC, a pinned block 20 behind the head, local only
anvil --fork-url $UP --fork-block-number $B --host 127.0.0.1 --port 8545 \
  --retries 10 --fork-retry-backoff 2000 --timeout 60000 > $OUT/anvil.log 2>&1 &
echo $! > $OUT/anvil.pid; sleep 5; cast client -r http://127.0.0.1:8545

# 2. the real deploy pipeline, on the fork. REDEPLOY marks ParametersStorage
#    not deployed in the scratch copy; the tracked files already mark the three
#    replaced contracts. Expect 12 deployments: 8 new, 3 replaced and
#    ParametersStorage. 998 prints the Hub owner transaction, since anvil's
#    account isn't the Hub owner.
env -i PATH="$PATH" HOME="$HOME" REHEARSAL_DIR=$OUT REDEPLOY=ParametersStorage \
  npx hardhat deploy --network $NET --config scripts/rfc27-mainnet-fork.config.ts 2>&1 | tee $OUT/deploy.log

# 3. the Hub owner's two transactions: 998, then the activation at the current epoch
env -i PATH="$PATH" HOME="$HOME" scripts/rfc27-mainnet-fork-hub.sh $NET $OUT/deploy.log | tee $OUT/hub.txt
#    Or, in place of step 3, the rehearsal's own hub phase. It adds the guard
#    checks, the smallest gas limits and the Hub's contract order:
# env -i PATH="$PATH" HOME="$HOME" RFC27_FORK_OF_MAINNET=1 RFC27_NETWORK=$NET ACTIVATION=current \
#   REHEARSAL_DIR=$OUT DEPLOY_LOG=$OUT/deploy.log PHASE=hub \
#   npx hardhat run scripts/rfc27-testnet-fork-rehearsal.ts --network $NET --config scripts/rfc27-mainnet-fork.config.ts

# 4. the checks: must end "0 failed"
env -i PATH="$PATH" HOME="$HOME" EXPECT_VERSIONS="$EXPECT_VERSIONS" scripts/rfc27-mainnet-fork-checks.sh $NET | tee $OUT/checks.txt

# 5. optional, and only after the hub phase in place of step 3: the pause
#    switch, then one marketplace cycle. Best effort on a mainnet fork; a
#    failure here needs reading before it counts against the contracts.
# RUN="npx hardhat run scripts/rfc27-testnet-fork-rehearsal.ts --network $NET --config scripts/rfc27-mainnet-fork.config.ts"
# env -i PATH="$PATH" HOME="$HOME" RFC27_FORK_OF_MAINNET=1 RFC27_NETWORK=$NET REHEARSAL_DIR=$OUT PHASE=switch $RUN
# env -i PATH="$PATH" HOME="$HOME" RFC27_FORK_OF_MAINNET=1 RFC27_NETWORK=$NET REHEARSAL_DIR=$OUT SELLERS=$SELLERS PHASE=cycle $RUN

# 6. stop this anvil, by its PID
kill $(cat $OUT/anvil.pid)
```

Before the real deploy, rerun steps 1 to 4 at a fresh block.

## What each step proves

- **Step 2: the deploy pipeline, as Brana will run it.**
  - It runs on today's mainnet state with the branch's parameters.json "mainnet".
  - Step 000 accepts the set of contracts.
  - Every contract deploys.
  - The printed Hub transaction registers, re-initializes and parameterizes everything in one transaction.
- **Step 3: the Hub transaction and activation work on mainnet state.**
  - The Hub transaction goes through from the real Hub owner, under 2^24 gas, on top of mainnet's real state.
  - The activation at the current epoch is accepted right after it.
  - The script prints the gas each one used; set the real transaction's limit from those figures.
- **Check 1: nothing changed except what was meant to.**
  - The ParametersStorage swap carried every one of the 17 live values over unchanged, so no other protocol setting moved.
- **Check 2: quorum and treasury.**
  - Base keeps quorum 2 and Gnosis keeps 3.
  - No treasury is set, so the purchase fee is 0.
- **Check 3:** the marketplace settings live in ParametersStorage with the approved values.
- **Check 4:** all 13 cached readers, ContextGraphs included, now read the new ParametersStorage. None is left on the old one.
- **Check 5: 10.2.1 nodes work against the new contracts without an update.** Their views answer the same values.
- **Check 6:** the marketplace is open now, and not paused.
- **Check 7:** the old contracts are out of the Hub, and the versions are the intended ones.
- **Step 5:** a full buy, serve, settle and claim cycle on mainnet state, and the pause switch. Best effort.

## What waits for the contracts branch

- The new ParametersStorage getter and setter names.
  - The checks take candidates.
  - The hub phase takes `RFC27_PS_<LAMBDA|ITEMS|GROUPS|BUDGETS>_GETTER`.
- The parameters.json layout under ParametersStorage, including the Gnosis quorum override.
- Changes to 052e and 998: how the new setters are forwarded, and that 052e no longer sets the moved values.
- Whether the branch marks ParametersStorage not deployed in the tracked mainnet files. If it does, `REDEPLOY` can stay empty; if not, keep it.
- `EXPECT_VERSIONS`, and any new cached reader, such as ServiceSubscriptionsWallet.
- The hub phase's wiring checks (`servicePairWorks` and the minimum versions) know 1.5.0 with 10.5.0 only once the contracts session's pairing edit lands on its branch.
