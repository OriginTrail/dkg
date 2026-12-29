import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { FORMER_OXIGRAPH_CHECKSUMS, FORMER_OXIGRAPH_VERSION, OXIGRAPH_VERSION, oxigraphFileName } from '../src/daemon/oxigraph-binary.js';
import { MANAGED_OXIGRAPH_BACKEND, startManagedOxigraph } from '../src/daemon/oxigraph-managed.js';
import { freePort } from './fixtures/oxigraph-server-real-fixture.js';

it('the real files: new one, then no download with an empty place for it, then the download works again', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'real-'));
  const cache = join(dataDir, 'oxigraph');
  await mkdir(cache);
  const bytes = new Uint8Array(await (await fetch(`https://github.com/oxigraph/oxigraph/releases/download/v${FORMER_OXIGRAPH_VERSION}/oxigraph_v${FORMER_OXIGRAPH_VERSION}_x86_64_linux_gnu`)).arrayBuffer());
  expect(createHash('sha256').update(bytes).digest('hex')).toBe(FORMER_OXIGRAPH_CHECKSUMS['linux-x64']);
  const former = join(cache, oxigraphFileName(FORMER_OXIGRAPH_VERSION));
  await writeFile(former, bytes); await chmod(former, 0o755);
  const pinned = join(cache, oxigraphFileName(OXIGRAPH_VERSION));
  const run = async (name: string, broken: boolean) => {
    const lines: string[] = [];
    const m = await startManagedOxigraph({
      config: { store: { backend: MANAGED_OXIGRAPH_BACKEND, options: { port: await freePort() } } }, dataDir,
      log: (l) => { lines.push(l); }, readyTimeoutMs: 60_000,
      ...(broken ? { binaryIo: { fetch: async () => new Response(null, { status: 404 }) } } : {}),
    });
    try {
      const put = await fetch(m!.handle.updateEndpoint, { method: 'POST', headers: { 'content-type': 'application/sparql-update' }, body: `INSERT DATA { GRAPH <urn:g> { <urn:${name}> <urn:p> "${name}" } }` });
      expect(put.ok).toBe(true);
      const got = await (await fetch(m!.handle.queryEndpoint, { method: 'POST', headers: { 'content-type': 'application/sparql-query', accept: 'application/sparql-results+json' }, body: 'SELECT ?s WHERE { GRAPH <urn:g> { ?s <urn:p> ?o } }' })).json() as { results: { bindings: { s: { value: string } }[] } };
      return { rows: got.results.bindings.map((b) => b.s.value).sort(), former: lines.filter((l) => l.includes('former version')).length };
    } finally { await m!.handle.stop(); }
  };
  expect(await run('a', true)).toEqual({ rows: ['urn:a'], former: 1 });
  expect(await run('b', false)).toEqual({ rows: ['urn:a', 'urn:b'], former: 0 });
  await writeFile(pinned, 'damaged');
  expect(await run('c', true)).toEqual({ rows: ['urn:a', 'urn:b', 'urn:c'], former: 1 });
  expect(await run('d', false)).toEqual({ rows: ['urn:a', 'urn:b', 'urn:c', 'urn:d'], former: 0 });
}, 300_000);
