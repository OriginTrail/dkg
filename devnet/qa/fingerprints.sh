#!/bin/bash
# Renews the generated checksums of the n8n runtime on this commit and prints the change.
set -eu
node packages/cli/scripts/n8n-implementation-fingerprints.mjs --write
git diff -- packages/cli/src/semantic-runtime-n8n-implementation.generated.ts
