// lane-plugin.mjs: a vitest plugin that gives every test a Blazegraph namespace where it, or a source under test, opens an embedded Oxigraph store.
// It replaces two modules of the storage package, in src and in dist: adapters/oxigraph and adapters/oxigraph-worker. Nothing in the checkout changes.
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
const LANE = fileURLToPath(new URL('./lane-store.mjs', import.meta.url)), HERE = dirname(LANE), MARK = '\0lane:';
const ADAPTER = /^(.*\/packages\/storage\/(?:src|dist)\/adapters)\/(oxigraph|oxigraph-worker)\.(?:js|ts)$/;
export function lanePlugin(checkout) {
  return { name: 'store-lane', enforce: 'pre',
    async resolveId(id, importer) {
      if (id.startsWith(MARK)) return id;
      const from = importer?.startsWith(MARK) ? undefined : importer?.split('?')[0];
      // These tools lie outside the checkout.
      if (from && dirname(from) === HERE && /^(?:@origintrail-official\/|vitest$)/.test(id)) return this.resolve(id, resolve(checkout, 'packages/query/package.json'), { skipSelf: true });
      if (!from && importer) return null;
      const path = id.startsWith('.') && from ? resolve(dirname(from), id) : id, found = ADAPTER.exec(path.split('?')[0]);
      return found ? `${MARK}${found[1]}/${found[2]}` : null;
    },
    load(id) {
      if (!id.startsWith(MARK)) return null;
      const full = id.slice(MARK.length), dir = dirname(full), name = full.slice(dir.length + 1), end = dir.includes('/packages/storage/src/') ? 'ts' : 'js';
      const at = (file) => JSON.stringify(`${dir}/${file}.${end}`), real = JSON.stringify(`/@fs${dir}/${name}.${end}?real`);
      if (name === 'oxigraph-worker') return `export * from ${real};\nimport ${real};\nimport { OxigraphStore } from ${JSON.stringify(`${MARK}${dir}/oxigraph`)};\n`
        + `import { registerTripleStoreAdapter } from ${at('../triple-store')};\nregisterTripleStoreAdapter('oxigraph-worker', async (o) => new OxigraphStore(o?.path, { readOnly: o?.readOnly === true }));`;
      return `import { BlazegraphStore } from ${at('blazegraph')};\nimport { renderBlazegraphNamespaceXml } from ${at('../blazegraph-namespace-manager')};\n`
        + `import { registerTripleStoreAdapter } from ${at('../triple-store')};\nimport { laneNamespace, laneCounted } from ${JSON.stringify(LANE)};\n`
        + `export class OxigraphStore extends BlazegraphStore {\n  constructor(path, options = {}) { super(laneNamespace(path, options, renderBlazegraphNamespaceXml)); }\n  async flush() {}\n}\nlaneCounted(OxigraphStore.prototype, BlazegraphStore.prototype);\n`
        + (process.env.LANE_ONE_DELETE === '1' ? 'OxigraphStore.prototype.deleteByPatternWithoutCount = async function (...args) { await this.deleteByPattern(...args); };\n' : '')
        + `registerTripleStoreAdapter('oxigraph', async (o) => new OxigraphStore(undefined, { readOnly: o?.readOnly === true }));\n`
        + `registerTripleStoreAdapter('oxigraph-persistent', async (o) => { if (!o?.path) throw new Error('oxigraph-persistent requires options.path'); return new OxigraphStore(o.path, { readOnly: o?.readOnly === true }); });`;
    } };
}
