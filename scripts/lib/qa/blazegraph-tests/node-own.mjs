/**
 * Loaded into every test process before Vitest (`vitest.config.mjs`). A browser environment and the tests themselves put
 * a `fetch` of their own in place of Node's. The store has to go on asking its server.
 */
const { fetch, AbortController, AbortSignal } = globalThis;
globalThis[Symbol.for('blazegraph-tests-node')] ??= { fetch, AbortController, AbortSignal };
