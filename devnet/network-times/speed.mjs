// speed.mjs: how fast this machine is with one thread, whatever version runs: the best of five tries at the same work, in ms (smaller is faster). Prints {cpu, threads, ms}.
// The hosted machines differ by a factor of two, so times that depend on computing are compared beside this number.
import { createHash } from 'node:crypto';
import { cpus } from 'node:os';
const tries = Array.from({ length: 5 }, () => {
  const at = performance.now();
  const lines = Array.from({ length: 60_000 }, (_, i) => `<urn:speed:${(i * 7919) % 60_000}> <urn:p> "value ${i}" .`).sort();
  createHash('sha256').update(lines.join('\n')).digest('hex');
  JSON.parse(JSON.stringify(lines));
  return performance.now() - at;
});
console.log(JSON.stringify({ cpu: cpus()[0]?.model.replace(/\(R\)|\(TM\)| CPU.*| Processor.*/g, '').replace(/\s+/g, ' ').trim() ?? '?', threads: cpus().length, ms: Math.round(Math.min(...tries) * 10) / 10 }));
