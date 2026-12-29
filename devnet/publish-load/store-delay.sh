#!/usr/bin/env bash
# store-delay.sh on [MS] | off: on a hosted Linux machine, gives the traffic between the four Cores and their stores (Blazegraph 19999, Oxigraph servers 7901 and 7902)
# a delay of MS each way, like a store that needs longer for each request. Everything else stays as fast as it is. The last line says what is on, or why nothing is.
set -uo pipefail
case ${1:-} in
  off) sudo tc qdisc del dev lo root 2> /dev/null; echo "no delay"; exit 0 ;;
  on) ;;
  *) echo "usage: store-delay.sh on [MS] | off" >&2; exit 2 ;;
esac
MS=${2:-40}; PORTS="${DEVNET_BLAZEGRAPH_PORT:-19999} 7901 7902"
no() { sudo tc qdisc del dev lo root 2> /dev/null; echo "NO DELAY: $*"; exit 0; }
[ "$(uname -s)" = Linux ] || no "not Linux"
if ! sudo modprobe sch_netem 2> /dev/null; then
  sudo apt-get update -qq > /dev/null 2>&1; sudo apt-get install -y -qq "linux-modules-extra-$(uname -r)" > /dev/null 2>&1
  sudo modprobe sch_netem || no "the kernel has no netem"
fi
sudo tc qdisc del dev lo root 2> /dev/null
# Everything goes to the first band, without a delay, unless a filter below says otherwise.
sudo tc qdisc add dev lo root handle 1: prio bands 4 priomap 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 || no "no prio queue"
sudo tc qdisc add dev lo parent 1:3 handle 30: netem delay "${MS}ms" limit 100000 || no "no delay"
for port in $PORTS; do
  sudo tc filter add dev lo parent 1: protocol ip prio 1 u32 match ip protocol 6 0xff match ip dport "$port" 0xffff flowid 1:3 \
    && sudo tc filter add dev lo parent 1: protocol ip prio 1 u32 match ip protocol 6 0xff match ip sport "$port" 0xffff flowid 1:3 || no "no filter for port $port"
done
took() { curl -s -o /dev/null -w '%{time_connect}' --max-time 5 "http://127.0.0.1:$1/" 2> /dev/null; }
said=""
for port in $PORTS; do t=$(took "$port"); said="$said $port: $t s;"; awk -v t="$t" -v ms="$MS" 'BEGIN { exit !(t * 1000 >= 1.8 * ms) }' || no "opening a connection to port $port takes only $t s"; done
echo "delay on: ${MS} ms each way between the Cores and their stores; opening a connection takes$said to node 1's own API $(took 9201) s"
