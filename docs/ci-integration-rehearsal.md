# Integration rehearsals

Start with a draft integration PR targeting `testnet-canary`. Every push gets
CI on the proposed merge. Add the `ci:full` label for all Node and EVM integration
checks. Solidity tests run in four shards when the diff requires them.

Use **Integration rehearsal** when the question is whether a particular branch
tip works on its own, for example before adding the next change to a batch.
This gives a focused smoke result on the commit without running the instrumented
Solidity coverage job on every iteration. Skip this extra run if PR CI already
answers the question.

## Run it

The workflow must have reached the default branch and be present on the
branch being tested. Select that branch in Actions and enter its full commit
SHA, or run this from the DKG checkout with the intended commit checked out
and pushed.

```sh
branch=$(git branch --show-current)
commit=$(git rev-parse HEAD)
gh workflow run integration-rehearsal.yml -R OriginTrail/dkg --ref "$branch" -f commit="$commit"
```

The workflow checks that the selected branch resolved to the requested commit
and that this commit supplied the workflow. If the branch moved, verify the new
tip before dispatching again. Check the full SHA in **Rehearsal results**.
Use **Re-run all jobs** for a retry. Evidence from different attempts cannot
be combined.

The following checks run in parallel after the identity check.

- The same four Hardhat shards as PR CI, with fresh TypeChain bindings and
  verified Mocha results. The rehearsal compiles from scratch.
- All four Node 26 chain RPC transport assertions.
- The existing network workflow builds the Node packages and CLI, then starts
  three separate six-node networks. `greenfield-10min` exercises publishing,
  updates and proofs. `node-store-persistence` checks storage of a publish
  event on every node. `agent-restart-gossip` checks messaging after restarts.
  All three results are required.

Only the focused checks above are exercised. The rehearsal cannot supply
either CI or nightly evidence in a [release decision](../RELEASE_PROCESS.md#6a1-verify-the-complete-release-decision).
For coverage-sensitive edits, run full CI. For a frozen release candidate,
run full CI directly on the final commit and follow the normal release process,
including comprehensive devnet, package certification and harness evidence.
The rehearsal has no publication step and needs no network credentials.

## Measure the pilot

Record ten consecutive dispatches on representative intermediate commits.
Keep the links, SHA, attempt and outcome, including failures and cancellations.
This command shows the most recent ten dispatches and the elapsed time from
creation through the last update, including queueing. Record each initial
result before retrying, as a rerun changes the update time. Exclude unfinished
or cancelled runs and retries from the successful first-attempt median. Report
those counts and the number of successful observations alongside that median.

```sh
gh api 'repos/OriginTrail/dkg/actions/workflows/integration-rehearsal.yml/runs?event=workflow_dispatch&per_page=10' \
  --jq '.workflow_runs[] | [.html_url,.head_sha,.run_attempt,.status,.conclusion,.created_at,.updated_at] | @tsv'
```

Target a median under 30 minutes. Compare with direct full CI on similar
changes and record any defect full CI caught after the smoke run passed.
