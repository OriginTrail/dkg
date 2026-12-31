/**
 * A Vitest plugin that gives a test a Blazegraph namespace wherever it, or a source under test, opens the built-in
 * Oxigraph store. It replaces two modules of the storage package, in `src` and in `dist`: `adapters/oxigraph` and
 * `adapters/oxigraph-worker`. The other adapters ask with `fetchForStore`. Nothing in the checkout changes.
 */
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const NAMESPACES = fileURLToPath(new URL('./namespaces.mjs', import.meta.url));
const HERE = dirname(NAMESPACES);
/** The root has neither Vitest nor our packages. This one has both. */
const HAS_BOTH = resolve(HERE, '../../../../packages/query/package.json');
const MARK = '\0blazegraph-tests:';
const ADAPTER = /^(.*\/packages\/storage\/(?:src|dist)\/adapters)\/(oxigraph|oxigraph-worker)\.(?:js|ts)$/;
const ASKS = /\/packages\/storage\/(?:src|dist)\/adapters\/[^/]+\.(?:js|ts)$/;

export function blazegraphInPlaceOfOxigraph() {
  return {
    name: 'blazegraph-in-place-of-oxigraph',
    enforce: 'pre',
    resolveId(id, importer) {
      if (id.startsWith(MARK)) return id;
      const from = importer?.startsWith(MARK) ? undefined : importer?.split('?')[0];
      // What the replaced module itself imports is the real thing.
      if (!from && importer) return null;
      if (from && dirname(from) === HERE && /^(?:@origintrail-official\/|vitest$)/.test(id)) return this.resolve(id, HAS_BOTH, { skipSelf: true });
      const file = id.startsWith('.') && from ? resolve(dirname(from), id) : id;
      const found = ADAPTER.exec(file.split('?')[0]);
      return found ? `${MARK}${found[1]}/${found[2]}` : null;
    },
    transform(code, id) {
      if (id.startsWith(MARK) || !ASKS.test(id.split('?')[0]) || !/\bfetch\(/.test(code)) return null;
      return { code: `import { fetchForStore as fetch } from ${JSON.stringify(NAMESPACES)}; ${code}`, map: null };
    },
    load(id) {
      if (!id.startsWith(MARK)) return null;
      const adapter = id.slice(MARK.length);
      const folder = dirname(adapter);
      const end = folder.includes('/packages/storage/src/') ? 'ts' : 'js';
      const module = (file) => JSON.stringify(`${folder}/${file}.${end}`);
      if (adapter.endsWith('/oxigraph-worker')) {
        const real = JSON.stringify(`/@fs${adapter}.${end}?real`);
        return `
          export * from ${real};
          import ${real};
          import { OxigraphStore } from ${JSON.stringify(`${MARK}${folder}/oxigraph`)};
          import { registerTripleStoreAdapter } from ${module('../triple-store')};
          registerTripleStoreAdapter('oxigraph-worker', async (options) =>
            new OxigraphStore(options?.path, { readOnly: options?.readOnly === true }));`;
      }
      return `
        import { BlazegraphStore } from ${module('blazegraph')};
        import { renderBlazegraphNamespaceXml } from ${module('../blazegraph-namespace-manager')};
        import { registerTripleStoreAdapter } from ${module('../triple-store')};
        import { countOpenCalls, namespaceFor } from ${JSON.stringify(NAMESPACES)};
        export class OxigraphStore extends BlazegraphStore {
          constructor(path, options = {}) { super(namespaceFor(path, options, renderBlazegraphNamespaceXml)); }
          async flush() {}
        }
        countOpenCalls(OxigraphStore.prototype, BlazegraphStore.prototype);
        registerTripleStoreAdapter('oxigraph', async (options) =>
          new OxigraphStore(undefined, { readOnly: options?.readOnly === true }));
        registerTripleStoreAdapter('oxigraph-persistent', async (options) => {
          if (!options?.path) throw new Error('oxigraph-persistent requires options.path');
          return new OxigraphStore(options.path, { readOnly: options.readOnly === true });
        });`;
    },
  };
}
