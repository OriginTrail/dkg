// One process with one version of the embedded store: loads a file, then answers questions one by one.
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
const [version, file] = process.argv.slice(2), NQ = { format: 'application/n-quads' }, { Store } = createRequire(`${process.env.RUNNER_TEMP}/ox-${version}/package.json`)('oxigraph');
const store = new Store(), sha = (t) => createHash('sha256').update(t).digest('hex').slice(0, 16); let t = performance.now();
{ const lines = readFileSync(file, 'utf8').split('\n'); t = performance.now(); for (let i = 0; i < lines.length; i += 20_000) store.load(`${lines.slice(i, i + 20_000).join('\n')}\n`, NQ); }
const loaded = performance.now() - t; globalThis.gc?.(); process.send({ ready: true, ms: loaded, size: store.size });
process.on('message', (m) => {
  const b = performance.now(); let r;
  try { if (m.load !== undefined) store.load(m.load, NQ); else if (m.update) store.update(m.update); else r = store.query(m.q); } catch (error) { process.send({ ms: performance.now() - b, no: String(error?.message ?? error).slice(0, 120).replace(/\s+/g, ' ') }); return; }
  const ms = performance.now() - b, out = { ms }; if (r !== undefined) { out.n = Array.isArray(r) ? r.length : 1; if (m.events) out.events = r.map((x) => x.get('event').value); if (m.key) { const l = Array.isArray(r) ? r.map((x) => (x instanceof Map ? JSON.stringify([...x].map(([k, y]) => [k, /List|EPCs/.test(k) && y ? y.value.split(', ').sort().join() : y?.toString()]).sort()) : x.toString())).sort() : [String(r)]; out.key = sha(l.join('\n')); } }
  process.send(out);
});
