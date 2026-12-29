#!/usr/bin/env bash
# delay.sh on [NODES_MS] [CHAIN_MS] | off: on a hosted Linux machine, gives the traffic between the nodes of a local network (libp2p, ports 10001-10010) and to its
# chain (port 8545) a delay each way, so that round trips cost what they cost between real places. Everything else on the machine stays as fast as it is.
# The last line says what is on, or why nothing is. Never fails the job.
set -uo pipefail
case ${1:-} in
  off) sudo tc qdisc del dev lo root 2> /dev/null; echo "no delay"; exit 0 ;;
  on) ;;
  *) echo "usage: delay.sh on [NODES_MS] [CHAIN_MS] | off" >&2; exit 2 ;;
esac
NODES=${2:-60} CHAIN=${3:-30}
no() { sudo tc qdisc del dev lo root 2> /dev/null; echo "NO DELAY: $*"; exit 0; }
[ "$(uname -s)" = Linux ] || no "not Linux"
if ! sudo modprobe sch_netem 2> /dev/null; then
  sudo apt-get update -qq > /dev/null 2>&1; sudo apt-get install -y -qq "linux-modules-extra-$(uname -r)" > /dev/null 2>&1
  sudo modprobe sch_netem || no "the kernel has no netem"
fi
sudo tc qdisc del dev lo root 2> /dev/null
# Everything goes to the first band, without a delay, unless a filter below says otherwise.
sudo tc qdisc add dev lo root handle 1: prio bands 4 priomap 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 || no "no prio queue"
sudo tc qdisc add dev lo parent 1:3 handle 30: netem delay "${NODES}ms" limit 100000 || no "no delay for the nodes"
sudo tc qdisc add dev lo parent 1:4 handle 40: netem delay "${CHAIN}ms" limit 100000 || no "no delay for the chain"
band() { # BAND PORT: both directions
  sudo tc filter add dev lo parent 1: protocol ip prio 1 u32 match ip protocol 6 0xff match ip dport "$2" 0xffff flowid "$1" \
    && sudo tc filter add dev lo parent 1: protocol ip prio 1 u32 match ip protocol 6 0xff match ip sport "$2" 0xffff flowid "$1"
}
for port in $(seq 10001 10010); do band 1:3 "$port" || no "no filter for port $port"; done
band 1:4 8545 || no "no filter for the chain"
took() { curl -s -o /dev/null -w '%{time_connect}' --max-time 5 "http://127.0.0.1:$1/" 2> /dev/null; }
echo "delay on: ${NODES} ms between the nodes and ${CHAIN} ms to the chain, each way; opening a connection takes $(took 10001) s to node 1, $(took 8545) s to the chain, $(took 9201) s to node 1's own API"
