#!/usr/bin/env bash
#
# Shared helpers for devnet suites that wait for random-sampling proofs. Source
# this file after devnet-publish-helpers.sh (it mines with devnet_mine_blocks).
# The caller sets DEVNET_DIR, HARDHAT_PORT and CONTRACTS_JSON.
# lib/devnet-proof-journal.mjs says what counts as a proof.

_devnet_proof_journal() {
  HARDHAT_PORT="${HARDHAT_PORT:-8545}" CONTRACTS_JSON="$CONTRACTS_JSON" \
    node "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib/devnet-proof-journal.mjs" "$@"
}

# Args: core numbers. Prints the baseline that devnet_wait_for_proofs takes.
devnet_proof_baseline() {
  _devnet_proof_journal baseline "$DEVNET_DIR" "$@"
}

# Args: baseline, kaId (or "any"), every-core (or "any-core"), [rounds].
# Each round mines past the next proof period (100 blocks on the devnet), then
# gives the Cores 15 seconds (three of their ticks). Prints what the journal
# check saw last. Status 0: the wanted proofs landed. 1: not within the rounds.
# 2: the journals could not be read, or a chain read failed three times in a row
# (the message on stderr names it).
devnet_wait_for_proofs() {
  local baseline="$1" ka="$2" cores="$3" rounds="${4:-12}" round poll status answer=""
  for round in $(seq 1 "$rounds"); do
    devnet_mine_blocks 120 "${HARDHAT_PORT:-8545}" || { echo "could not mine blocks" >&2; return 2; }
    for poll in 1 2 3 4 5; do
      sleep 3
      status=0
      answer=$(_devnet_proof_journal check "$DEVNET_DIR" "$baseline" "$ka" "$cores") || status=$?
      [ "$status" -eq 1 ] && continue
      printf '%s\n' "$answer"
      return "$status"
    done
    echo "  proof round $round of $rounds: ${answer:0:600}" >&2
  done
  printf '%s\n' "$answer"
  return 1
}
