#!/usr/bin/env bash
set -eu
STAMP=1 AUTH=test ARRIVAL_SECS=10 JOB_SECS=10 MISSED_FIRST=""
exec 3>&2
. "$HERE/../../../devnet-lib.sh"
. "$HERE/../../qa/content-shapes.sh"
ok() { echo "OK $*"; }
bad() { echo "BAD $*"; }
store_label() { echo "node$1"; }
node_port() { echo "$1"; }
json() { node -e 'const a = process.argv.slice(2); console.log(JSON.stringify(eval("(" + process.argv[1] + ")")))' "$@"; }
exec 5<<<"$RECEIVER"
# A file descriptor keeps the scripted queue advancing even in command substitutions.
exec 4<<<"$ADMISSIONS"
api() {
  if [[ -n "$SUB" && "$2" = POST ]]; then echo "body $4" >&3; fi
  case "$3" in
    */share-async)
      if [[ -n "$SUB" ]]; then echo "share path $3" >&3; fi
      echo 'share POST' >&3
      IFS= read -r response <&4 || { echo 'unexpected POST' >&3; exit 1; }
      IFS=: read -r code outcome job existing <<<"$response"
      printf '%s\n{"code":"PROMOTE_ADMISSION_UNAVAILABLE","retryable":true,"admissionOutcome":"%s","jobId":"%s","existingJobId":"%s"}\n' "$code" "$outcome" "$job" "$existing" ;;
    */share-jobs/*) echo "poll $3" >&3; printf '200\n{"state":"%s","lastError":"rejected"}\n' "$END_STATE" ;;
    *) printf '201\n{}\n' ;;
  esac
}
devnet_query_api_settling() {
  if [[ -n "$SUB" ]]; then echo "query $3 $6" >&3; fi
  echo "observed $1" >&3
  if [[ "$1" = *:2 ]]; then IFS= read -r row <&5 && echo "$row"; else echo "$RIGHT"; fi
}
shapes() { node "$CLI" "$@"; }
sleep() { echo 'retry' >&3; }
share_and_expect core 1 cg "$SUB" plain 2
