#!/usr/bin/env bash
#
# devnet-lib.sh — shared helpers for the devnet proof/soak scripts. SOURCE this
# (`. "$REPO_ROOT/scripts/devnet-lib.sh"`), do not execute it.
#
# Centralizes the node auth / HTTP / JSON-extraction helpers that were copied
# (and drifting) across devnet-test-*.sh. Result accounting (ok/bad/log and the
# PASS/FAIL counters) is deliberately left in each script: the prefixes differ.
#
# Contract — the sourcing script must export/set before use:
#   DEVNET_DIR        path to the devnet home (.devnet)
#   API_PORT_BASE     base API port (node N → API_PORT_BASE + N - 1)
# Optional:
#   DKG_API_MAXTIME   curl --max-time for api() (seconds, default 120)
#
# bash 3.2 compatible. No side effects on source (only function definitions).

# node auth + addressing -----------------------------------------------------
node_token() { grep -v '^#' "$DEVNET_DIR/node$1/auth.token" 2>/dev/null | tr -d '[:space:]'; }
node_port()  { echo $((API_PORT_BASE + $1 - 1)); }

# HTTP: api <node> <METHOD> <path> [body] -> stdout "<httpcode>\n<body>" --------
api() {
  local n="$1" m="$2" p="$3" b="${4:-}" port token tmp code
  port=$(node_port "$n"); token=$(node_token "$n"); tmp="$(mktemp "${TMPDIR:-/tmp}/dkg-api-XXXXXX")"
  local -a a=(-sS --max-time "${DKG_API_MAXTIME:-120}" --connect-timeout 5 -o "$tmp" -w '%{http_code}' -X "$m"
    -H "Authorization: Bearer $token" -H 'Content-Type: application/json')
  [ -n "$b" ] && a+=(--data "$b")
  code=$(curl "${a[@]}" "http://127.0.0.1:${port}${p}" 2>/dev/null || echo 000)
  printf '%s\n' "$code"; cat "$tmp" 2>/dev/null; rm -f "$tmp"
}
code_of() { printf '%s' "$1" | head -1; }
body_of() { printf '%s' "$1" | tail -n +2; }
# node_up <node> -> exit 0 when the node's daemon answers /api/status with HTTP 200.
node_up() { [ "$(code_of "$(api "$1" GET /api/status)")" = "200" ]; }

# listens <port> -> exit 0 when something listens on that port of this machine.
listens() { (exec 3<>"/dev/tcp/127.0.0.1/$1") 2>/dev/null; }

# Extra nodes ----------------------------------------------------------------
# remove_extra_node <node> <log prefix>: stops a node that a script added, keeps
# its log as <log prefix>-node<node>.log, and removes its folder. Returns 1, and
# leaves the folder, when the node still answers: the suites after a script that
# adds a node expect the devnet's usual nodes.
remove_extra_node() {
  local n="${1:?a node number}" logs="${2:?a log prefix}" scripts
  scripts="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
  # stop-node finds every process of the node; the pid file names only one.
  "$scripts/devnet.sh" stop-node "$n" > "$logs-stop.log" 2>&1
  cp "$DEVNET_DIR/node$n/daemon.log" "$logs-node$n.log" 2>/dev/null
  if listens "$(node_port "$n")"; then
    echo "  FAIL: node $n still answers after stop-node (see $logs-stop.log)"
    return 1
  fi
  rm -rf "$DEVNET_DIR/node$n"
  echo "  node $n stopped and removed"
}

# JSON: field <json> <dot.path> -> value ("" if missing; objects/arrays JSON'd) -
field() { J="$2" node -e 'let d="";process.stdin.on("data",c=>d+=c);process.stdin.on("end",()=>{let j;try{j=JSON.parse(d)}catch(e){process.stdout.write("");return}let v=j;for(const k of process.env.J.split("."))v=(v==null?undefined:v[k]);process.stdout.write(v==null?"":(typeof v==="object"?JSON.stringify(v):String(v)))})' <<<"$1"; }

# Protocol constants ---------------------------------------------------------
# Resolve a string constant through the built core package API. This is a real
# module/export boundary: harmless TypeScript formatting changes cannot break
# devnet scripts that consume canonical wire identifiers.
protocol_const() {
  local const_name="$1" lib_dir
  lib_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
  node "$lib_dir/lib/core-constant.mjs" "$const_name"
}

# Assets ---------------------------------------------------------------------
# share_statement <node> <context graph> <asset name> <subject> <text>
# Creates an asset with one statement (<subject> schema:name <text>), closes it
# and shares it. A share that is not complete yet is asked again, for a node
# that started seconds ago. On a refusal it prints the node's answer to stderr
# and returns 1. Each answer goes into a variable first: as a command argument,
# "$(api … "{\"a\":1,\"b\":2}")" is brace-expanded by bash 3.2.
share_statement() {
  local n="$1" cg="$2" name="$3" quads answer code _
  quads="[{\"subject\":\"$4\",\"predicate\":\"http://schema.org/name\",\"object\":\"\\\"$5\\\"\",\"graph\":\"\"}]"
  answer="$(api "$n" POST /api/knowledge-assets "{\"contextGraphId\":\"$cg\",\"name\":\"$name\"}")"
  case "$(code_of "$answer")" in 200|201) ;; *) echo "create $name on node$n: $answer" >&2; return 1 ;; esac
  answer="$(api "$n" POST "/api/knowledge-assets/$name/wm/write" "{\"contextGraphId\":\"$cg\",\"quads\":$quads}")"
  [ "$(code_of "$answer")" = 200 ] || { echo "write $name on node$n: $answer" >&2; return 1; }
  answer="$(api "$n" POST "/api/knowledge-assets/$name/wm/finalize" "{\"contextGraphId\":\"$cg\"}")"
  [ "$(code_of "$answer")" = 200 ] || { echo "finalize $name on node$n: $answer" >&2; return 1; }
  for _ in $(seq 1 18); do
    answer="$(api "$n" POST "/api/knowledge-assets/$name/swm/share" "{\"contextGraphId\":\"$cg\"}")"
    code="$(code_of "$answer")"
    [ "$code" = 200 ] && return 0
    echo "share $name on node$n, not complete yet: $answer" >&2
    case "$code" in 207|409|429|503|504|000) sleep 5 ;; *) return 1 ;; esac
  done
  return 1
}

# Connections ----------------------------------------------------------------
# connection_opened_at <node> <peer id> -> when the newest open connection to
# that peer opened (ms), "" when there is none.
connection_opened_at() {
  local answer; answer="$(api "$1" GET /api/connections)"
  body_of "$answer" | PEER="$2" node -e 'let d="";process.stdin.on("data",c=>d+=c);process.stdin.on("end",()=>{let a=[];try{a=JSON.parse(d).connections??[]}catch{}const t=a.filter(c=>c.peerId===process.env.PEER).map(c=>c.openedAt??1);process.stdout.write(t.length?String(Math.max(...t)):"")})'
}
# rejoin_node <node>: waits until a node that was started again answers and every
# other running node has a connection to it. Nodes that lost a peer do not all
# dial it again by themselves, and the next test counts on a whole network.
rejoin_node() {
  local n="$1" addr peer dir other missing='' _
  for _ in $(seq 1 120); do node_up "$n" && break; sleep 1; done
  node_up "$n" || { echo "node$n does not answer after its start" >&2; return 1; }
  addr="$(cat "$DEVNET_DIR/node$n/multiaddr" 2>/dev/null || true)"; peer="${addr##*/p2p/}"
  [ -n "$peer" ] || { echo "node$n has no saved address" >&2; return 1; }
  for _ in $(seq 1 30); do
    missing=''
    for dir in "$DEVNET_DIR"/node[0-9]*; do
      other="${dir##*/node}"
      case "$other" in ''|*[!0-9]*|"$n") continue ;; esac
      node_up "$other" || continue
      [ -n "$(connection_opened_at "$other" "$peer")" ] && continue
      missing="$missing node$other"
      api "$other" POST /api/connect "{\"multiaddr\":\"$addr\"}" >/dev/null
    done
    [ -z "$missing" ] && return 0
    sleep 2
  done
  echo "no connection to node$n from:$missing" >&2
  return 1
}
