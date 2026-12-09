# Publisher tests with a live Blazegraph

These suites run in the required `tornado-blazegraph` CI lane. The ordinary
publisher test command covers tests that do not require a live backend.

To run the wallet-ownership regression locally, start a disposable Blazegraph
and set its SPARQL endpoint:

```sh
BLAZEGRAPH_TEST_URL=http://127.0.0.1:9999/bigdata/namespace/kb/sparql \
  pnpm --filter @origintrail-official/dkg-publisher exec vitest run \
  --config vitest.blazegraph.config.ts test-live/async-lift-wallet-ownership.blazegraph.test.ts
```

The suite fails if the endpoint is missing or unavailable. It creates and
removes its own namespace, and verifies that a proof-bound wallet stays owned
after lease expiry while another wallet can make progress. It has no temporary
skip exception. The live config and `test-policy/test-routes.json` declare its
required execution route.
