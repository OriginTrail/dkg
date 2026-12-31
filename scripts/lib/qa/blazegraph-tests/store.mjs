/**
 * The store that a test gets in place of the built-in one. `store-plugin.mjs` hands in the parts of the storage package, from
 * its `src` or its `dist`, whichever the test or the source under test imports.
 */
import { countOpenCalls, namespaceFor } from './namespaces.mjs';

/** Makes the class and registers it for both backends of the built-in store. */
export function storeInPlaceOfOxigraph({ BlazegraphStore, renderBlazegraphNamespaceXml, registerTripleStoreAdapter }) {
  class OxigraphStore extends BlazegraphStore {
    constructor(path, options = {}) { super(namespaceFor(path, options, renderBlazegraphNamespaceXml)); }

    async flush() {}
  }
  countOpenCalls(OxigraphStore.prototype, BlazegraphStore.prototype);
  registerTripleStoreAdapter('oxigraph', async (options) => new OxigraphStore(undefined, { readOnly: options?.readOnly === true }));
  registerTripleStoreAdapter('oxigraph-persistent', async (options) => {
    if (!options?.path) throw new Error('oxigraph-persistent requires options.path');
    return new OxigraphStore(options.path, { readOnly: options.readOnly === true });
  });
  return OxigraphStore;
}

/** The store in a worker is the same one here, also for a test that makes it with `new`. */
export function workerInPlaceOfOxigraph(OxigraphStore, registerTripleStoreAdapter) {
  class OxigraphWorkerStore extends OxigraphStore {}
  registerTripleStoreAdapter('oxigraph-worker', async (options) => new OxigraphWorkerStore(options?.path, { readOnly: options?.readOnly === true }));
  return OxigraphWorkerStore;
}
