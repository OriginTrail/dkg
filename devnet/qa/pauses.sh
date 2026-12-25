#!/usr/bin/env bash
# pauses.sh: for every node, how often the chain index was reset under a read, how often a read then started over, and how often the node paused its reads.
set -u; all=0
count() { LC_ALL=C grep -a -cE "$1" "$2" || true; }
for f in .devnet/node*/daemon.log; do
  n=$(basename "$(dirname "$f")")
  p=$(count 'QA-WHY circuit opens: .*lifecycle cleared' "$f"); all=$((all+p))
  echo "$n: resets $(count 'QA-WHY index reset' "$f"), of these under a scan $(count 'QA-WHY index reset, scans under way: [1-9]' "$f"), reads started over $(count 'QA-WHY read starts over' "$f"), pauses because of a reset $p, pauses for other reasons $(( $(count 'QA-WHY circuit opens: ' "$f") - p )), all endpoints failed $(count 'RPC endpoints exhausted' "$f")"
done
echo "RESULT $all pauses because of a reset"
LC_ALL=C grep -a -hE 'QA-WHY circuit opens: ' .devnet/node*/daemon.log | cut -c1-160 | sort | uniq -c | sort -rn | head -12
exit 0
