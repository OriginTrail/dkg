/**
 * A Vitest plugin that gives a test a Blazegraph namespace wherever it, or a source under test, opens the built-in
 * Oxigraph store. It replaces two modules of the storage package, in `src` and in `dist`: `adapters/oxigraph` and
 * `adapters/oxigraph-worker`. The other adapters ask with `fetchForStore`, and long answers are read with `nextTurn`.
 * Nothing in the checkout changes.
 */
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const NAMESPACES = fileURLToPath(new URL('./namespaces.mjs', import.meta.url));
const STORE = fileURLToPath(new URL('./store.mjs', import.meta.url));
const HERE = dirname(NAMESPACES);
const MARK = '\0blazegraph-tests:';
const ADAPTER = /^(.*\/packages\/storage\/(?:src|dist)\/adapters)\/(oxigraph|oxigraph-worker)\.(?:js|ts)$/;
const ASKS = /\/packages\/storage\/(?:src|dist)\/adapters\/[^/]+\.(?:js|ts)$/;
const READS = /\/packages\/storage\/(?:src|dist)\/sparql-tsv-query-result\.(?:js|ts)$/;

/** The root has neither Vitest nor our packages. So the files beside this one get both from a package that has them, with either store. */
export function packagesForTheseFiles() {
  const hasBoth = resolve(HERE, '../../../../packages/query/package.json');
  return {
    name: 'packages-for-blazegraph-tests',
    enforce: 'pre',
    resolveId(id, importer) {
      const ours = importer && dirname(importer.split('?')[0]) === HERE && /^(?:@origintrail-official\/|vitest$)/.test(id);
      return ours ? this.resolve(id, hasBoth, { skipSelf: true }) : null;
    },
  };
}

export function blazegraphInPlaceOfOxigraph() {
  return {
    name: 'blazegraph-in-place-of-oxigraph',
    enforce: 'pre',
    resolveId(id, importer) {
      if (id.startsWith(MARK)) return id;
      const from = importer?.startsWith(MARK) ? undefined : importer?.split('?')[0];
      // What the replaced module itself imports is the real thing.
      if (!from && importer) return null;
      const file = id.startsWith('.') && from ? resolve(dirname(from), id) : id;
      const found = ADAPTER.exec(file.split('?')[0]);
      return found ? `${MARK}${found[1]}/${found[2]}` : null;
    },
    transform(code, id) {
      const file = id.split('?')[0];
      const handed = id.startsWith(MARK) ? undefined
        : ASKS.test(file) && /\bfetch\(/.test(code) ? 'fetchForStore as fetch' : READS.test(file) ? 'nextTurn as setImmediate' : undefined;
      return handed ? { code: `import { ${handed} } from ${JSON.stringify(NAMESPACES)}; ${code}`, map: null } : null;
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
          import { workerInPlaceOfOxigraph } from ${JSON.stringify(STORE)};
          export const OxigraphWorkerStore = workerInPlaceOfOxigraph(OxigraphStore, registerTripleStoreAdapter);`;
      }
      return `
        import { BlazegraphStore } from ${module('blazegraph')};
        import { renderBlazegraphNamespaceXml } from ${module('../blazegraph-namespace-manager')};
        import { registerTripleStoreAdapter } from ${module('../triple-store')};
        import { storeInPlaceOfOxigraph } from ${JSON.stringify(STORE)};
        export const OxigraphStore = storeInPlaceOfOxigraph({ BlazegraphStore, renderBlazegraphNamespaceXml, registerTripleStoreAdapter });`;
    },
  };
}
