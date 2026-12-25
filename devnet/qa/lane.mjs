// lane.mjs [SECONDS]: every node (or those named in WRITERS) shares one asset in devnet-test; prints after how many seconds each other node shows it in shared memory.
// Exit 1 when one has not arrived after SECONDS (150).
import { devnetFromEnv, bare } from '../../scripts/lib/devnet-check-run.mjs';
import { shareOne } from '../../scripts/lib/devnet-publish-one.mjs';
const limit = Number(process.argv[2] ?? 150) * 1000, GRAPH = 'devnet-test', predicate = 'urn:lane:text', stamp = Date.now();
const devnet = devnetFromEnv();
const wanted = [], WRITERS = (process.env.WRITERS ?? '1 2 3 4 5 6').split(' ').map(Number);
for (const writer of WRITERS) {
  const subject = `urn:lane:${stamp}:${writer}`;
  const client = await devnet.client(writer);
  const asked = Date.now();
  try {
    await shareOne({ client, contextGraphId: GRAPH, name: `lane-${stamp}-${writer}`, subject,
      quads: [{ subject, predicate, object: JSON.stringify(`from ${writer}`), graph: '' }] });
  } catch (error) { console.log(`FAIL node ${writer} cannot share: ${String(error.message).slice(0, 300)}`); continue; }
  const since = Date.now(); console.log(`node ${writer} shared in ${since - asked} ms`);
  for (const reader of [1, 2, 3, 4, 5, 6]) wanted.push({ writer, reader, subject, since });
}
const end = Date.now() + limit;
while (wanted.some(w => w.seconds === undefined) && Date.now() < end) {
  await Promise.all([1, 2, 3, 4, 5, 6].map(async reader => {
    const open = wanted.filter(w => w.reader === reader && w.seconds === undefined);
    if (open.length === 0) return;
    const { rows, error } = await devnet.rows(reader, { contextGraphId: GRAPH, view: 'shared-working-memory', sparql: `SELECT DISTINCT ?s WHERE { ?s <${predicate}> ?v }` });
    if (error) { for (const w of open) w.last = String(error).slice(0, 120); return; }
    const there = new Set(rows.map(row => bare(row.s)));
    for (const w of open) if (there.has(w.subject)) w.seconds = Math.round((Date.now() - w.since) / 1000);
  }));
  await new Promise(done => setTimeout(done, 1000));
}
for (const writer of WRITERS) {
  const mine = wanted.filter(w => w.writer === writer);
  if (mine.length) console.log(`from node ${writer}: ${mine.map(w => `node ${w.reader} ${w.seconds ?? `NOT AFTER ${limit / 1000}${w.last ? ` (${w.last})` : ''}`}`).join(', ')}`);
}
const bad = wanted.filter(w => w.seconds === undefined).length;
console.log(bad ? `FAIL ${bad} of ${wanted.length} did not arrive` : 'PASS=1 all arrived'); process.exit(bad ? 1 : 0);
