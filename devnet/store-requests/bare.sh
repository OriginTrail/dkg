#!/usr/bin/env bash
# bare.sh: the stores alone, on one Linux machine. Everything goes to $OUT.
set -uo pipefail
HERE=$(cd "$(dirname "$0")" && pwd); ROOT=$(cd "$HERE/../.." && pwd); export OUT=${OUT:-/tmp/out}; mkdir -p "$OUT" /tmp/ox
uname -r; nproc; sysctl net.ipv4.ip_local_port_range net.ipv4.tcp_tw_reuse net.ipv4.tcp_timestamps net.ipv4.tcp_fin_timeout; node -v
get() { # VERSION SHA256 (empty: the digest that the release page names)
  local file=oxigraph_v$1_x86_64_linux_gnu sha=$2
  [ -n "$sha" ] || sha=$(curl -fsSL -H "Authorization: Bearer $GH_TOKEN" "https://api.github.com/repos/oxigraph/oxigraph/releases/tags/v$1" | jq -r --arg f "$file" '.assets[] | select(.name == $f) | .digest' | sed 's/^sha256://')
  [ -n "$sha" ] || { echo "no digest for $1"; return 1; }
  curl -fsSL -o "/tmp/ox/$1" "https://github.com/oxigraph/oxigraph/releases/download/v$1/$file" && echo "$sha  /tmp/ox/$1" | sha256sum -c - && chmod +x "/tmp/ox/$1" && "/tmp/ox/$1" --version
}
ready() { for _ in $(seq 1 60); do curl -fs -o /dev/null -X POST -H 'content-type: application/sparql-query' -d 'ASK {}' "$1" && return; sleep 1; done; echo "no answer from $1"; return 1; }
node "$HERE/plain-server.mjs" & PLAIN=$!; sleep 1
node "$HERE/plain-client.mjs"; python3 "$HERE/plain-client.py"; kill "$PLAIN"

get 0.5.8 "$(grep -A1 "'linux-x64'" -A3 "$ROOT/packages/cli/src/daemon/oxigraph-binary.ts" | grep -oE "[0-9a-f]{64}")" || exit 1
get 0.5.14 "" || true
port=7801
for v in 0.5.8 0.5.14; do
  [ -x "/tmp/ox/$v" ] || continue
  "/tmp/ox/$v" serve --location "/tmp/ox/data-$v" --bind "127.0.0.1:$port" > "$OUT/server-$v.log" 2>&1 & S=$!
  ready "http://127.0.0.1:$port/query" || continue
  node "$HERE/bare.mjs" "Oxigraph $v" oxigraph "http://127.0.0.1:$port" | tee -a "$OUT/bare.txt"
  # The packets of 30 small requests, the last ones of them held back.
  sudo tcpdump -i lo -n -tt -c 260 "tcp port $port" > "$OUT/packets-$v.txt" 2> /dev/null & D=$!; sleep 2
  N=30 ONLY='fetch, as the node does: select' node "$HERE/bare.mjs" "Oxigraph $v" oxigraph "http://127.0.0.1:$port"
  # What a tracer sees of the server's own writes.
  if command -v strace > /dev/null; then sudo timeout 12 strace -f -tt -e trace=sendto,write,writev,setsockopt,accept4,shutdown -p "$S" -o "$OUT/writes-$v.txt" & T=$!; sleep 1; N=5 ONLY='fetch, as the node does: select' node "$HERE/bare.mjs" "Oxigraph $v" oxigraph "http://127.0.0.1:$port" > /dev/null; wait "$T"; fi
  sudo kill "$D" 2> /dev/null; kill "$S"; wait "$S" 2> /dev/null; port=$((port + 1))
done
# Blazegraph, the image that the project uses.
image=$(node -p "require('$ROOT/blazegraph-image.json').image")
if docker pull -q "$image" > /dev/null && docker run -d --name bg -p 127.0.0.1:29999:8080 "$image" > /dev/null; then
  U=
  for _ in $(seq 1 60); do for c in bigdata blazegraph; do curl -fs -o /dev/null "http://127.0.0.1:29999/$c/namespace/kb/sparql?query=ASK%20%7B%7D" && U="http://127.0.0.1:29999/$c/namespace/kb/sparql" && break 2; done; sleep 2; done
  echo "Blazegraph at ${U:-no address}"
  if [ -n "$U" ]; then
    node "$HERE/bare.mjs" 'Blazegraph, port' blazegraph "$U" | tee -a "$OUT/bare.txt"
    ip=$(docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' bg)
    ONLY='fetch, as the node does: select|fetch: update|fetch, connection: close each: select' node "$HERE/bare.mjs" 'Blazegraph, direct' blazegraph "${U/127.0.0.1:29999/$ip:8080}" | tee -a "$OUT/bare.txt"
  fi
fi
