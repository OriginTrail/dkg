# Shares that expire

Every node removes shares older than its limit, whatever its store and however the share reached it. The nodes, the data and the questions are the ones of [answers-on-every-store](../answers-on-every-store/README.md).

1. Node 1 makes a public graph with three published assets and three that are only shared. Every node has to show exactly these.
2. Once the shares are older than a minute, every node gets a lifetime of one minute for shared memory. Within two minutes no node may show an old share, and the published assets have to stay.
3. Node 1 shares one more asset. It has to arrive everywhere, and the old shares must not come back with it.

The lifetime of every node is set back afterwards, also after a failure.

## Run it

```bash
docker pull oxigraph/oxigraph:latest
./scripts/devnet.sh start 6
DKG_REQUIRE_ALL_STORES=1 pnpm test:devnet:answers-expired-shares
```

Give the suite a devnet of its own: step 2 removes every share older than a minute on all nodes. A store the devnet does not have is reported as `NOT RUN`; with `DKG_REQUIRE_ALL_STORES=1` that is a failure.
