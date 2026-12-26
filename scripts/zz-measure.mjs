// For trials only: one line about how edgeB downloaded the large graph, and one per pass.
import { execSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
const files = execSync(`find ${process.argv[2] ?? '/tmp/network-out'} -name 'node9-edgeB.daemon.log' 2>/dev/null || true`).toString().trim().split('\n').filter(Boolean);
const at = line => new Date(`${line.slice(0, 10)}T${line.slice(11, 19)}Z`).getTime();
for (const file of files.slice(0, 1)) {
  const lines = readFileSync(file, 'utf8').split('\n').filter(l => l.includes('one-graph-large'));
  const fetches = lines.filter(l => l.includes('VM recovery batch timing')).map(at);
  const passes = lines.filter(l => l.includes('VM reconcile pass timing')).map(l => ({ at: at(l), t: l.slice(11, 19), src: /source=(\w+)/.exec(l)[1],
    done: +/processed=(\d+)/.exec(l)[1], rec: +/reconciled=(\d+)/.exec(l)[1], pending: +/pending=(\d+)/.exec(l)[1], go: /continue=1/.test(l) }));
  const end = passes.find(p => p.pending === 0)?.at; const real = fetches.filter(f => !end || f <= end);
  const gaps = real.slice(1).map((f, i) => (f - real[i]) / 1000);
  const waits = passes.filter((p, i) => p.pending > 0 && p.rec > 0 && passes[i + 1]?.src === 'periodic' && passes[i + 1].at - p.at > 20_000).map(p => `${p.pending} left`);
  console.log(`MEASURED all there ${end && real.length ? (end - real[0]) / 1000 : '?'} s after the first fetch | longest gap ${Math.max(0, ...gaps)} s | waited for a sweep with: ${waits.join(', ') || 'nothing'} | overtaken ${lines.filter(l => l.includes('was overtaken')).length} | held back ${lines.filter(l => l.includes('per-CG cooldown')).length}`);
  console.log('PASSES ' + passes.slice(0, 16).map(p => `${p.t.slice(3)}${p.src[0]} ${p.rec}/${p.done}>${p.pending}${p.go ? '+' : ''}`).join(' | '));
}
if (files.length === 0) console.log('MEASURED no log of edgeB');
