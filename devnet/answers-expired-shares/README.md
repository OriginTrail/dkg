# Shares that expire

Every node removes shares older than its limit, whatever its store. The nodes, the data and the questions are the ones of [answers-on-every-store](../answers-on-every-store/README.md).

1. Node 1 makes a public graph with three published assets and three that are only shared. Every node has to show exactly these. The node on the embedded store is off while node 1 shares, and comes back without its older catch-up.
2. Once the shares are older than a minute, every node gets a lifetime of one minute for shared memory. Within two minutes no node may show an old share, and the published assets have to stay.
3. Every node gets its usual lifetime back, and node 1 shares one more asset. It has to arrive everywhere, and for a minute after that no node may show an old share again.

The lifetime of every node is set back in any case, also after a failure.

## How a share reaches a node

- **Node 1** wrote the shares itself.
- **The node on the embedded store** gets them through the signed catalog alone, in every run. The suite waits until its subscription is complete, stops it, lets node 1 share, and starts it with `DKG_SYNC_ON_CONNECT_ENABLED=0` and `DKG_SYNC_RECONCILER_ENABLED=0`. If the older catch-up brought it a share all the same, the suite fails and says so.
- **Nodes 2 to 6** get them through the catalog or through the older catch-up, whichever comes first. That is chance and differs from run to run, so a pass says nothing about both ways on each of these stores.

## Run it

```bash
docker pull oxigraph/oxigraph:latest
./scripts/devnet.sh start 6
DKG_REQUIRE_ALL_STORES=1 pnpm test:devnet:answers-expired-shares
```

Give the suite a devnet of its own: step 2 removes every share older than a minute on all nodes. When the devnet lacks a kind of store, the first test counts as skipped and says `NOT RUN on …`; the others run on the stores that are there. With `DKG_REQUIRE_ALL_STORES=1` it fails.
