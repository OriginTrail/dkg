#!/usr/bin/env bash
# Records the GH-3475 proof again for this tree and prints the changed files as a patch in base64.
set -euo pipefail
mkdir -p /tmp/proof
python3 "$(dirname "$0")/gh3475-proof.py" "$PWD" /tmp/proof
git diff --stat -- test-policy
echo "PATCH-BEGIN"
git diff --binary -- test-policy | gzip -9 | base64 -w 120
echo "PATCH-END"
