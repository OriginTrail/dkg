import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SearchPrototype } from './host.js';
import { executeSearchQuery } from './query.js';
const here = fileURLToPath(new URL('.', import.meta.url));
const args = process.argv.slice(2);
function option(name: string) {
  const i = args.indexOf(name);
  if (i < 0) return undefined;
  if (!args[i + 1]) throw new Error('Missing ' + name);
  return args[i + 1];
}
const dir = await mkdtemp(join(option('--output-parent') ?? tmpdir(), 'dkg-marketplace-search-'));
const app = await SearchPrototype.create(dir, option('--catalog'));
try {
  const query = await readFile(option('--query') ?? join(here, 'search.rq'), 'utf8');
  const first = await executeSearchQuery(app, query);
  const replay = await executeSearchQuery(app, query);
  const evidence = {
    scope: 'Local real Wasm + real marketplace gateway/seller, MockChainAdapter, no network spending',
    vectorBackend: 'Corpus TF-IDF / Float32 cosine; no learned semantic embedding model',
    first,
    replay,
  };
  await writeFile(join(dir, 'result.json'), JSON.stringify(evidence, null, 2) + '\n');
  console.log(JSON.stringify(evidence, null, 2));
  console.log('Evidence directory:', dir);
} finally {
  await app.close();
}
