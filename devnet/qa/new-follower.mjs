// new-follower.mjs FILLERS TARGETS SECONDS: how long a node that already follows FILLERS graphs takes to show the published asset
// of a graph it has just subscribed to; TARGETS such graphs, one after the other. Exit 1 when one hasn't arrived after SECONDS.
import { devnetFromEnv } from '../../scripts/lib/devnet-check-run.mjs';
import { minedTransaction, publishOne } from '../../scripts/lib/devnet-publish-one.mjs';
const [fillers = 24, targets = 6, seconds = 900] = process.argv.slice(2).map(Number), stamp = Date.now().toString(36);
const OWNER = 5, FOLLOWER = 6, rpc = `http://127.0.0.1:${process.env.HARDHAT_PORT || 8545}`, predicate = 'urn:new-follower:text';
const devnet = devnetFromEnv(), now = () => new Date().toISOString().slice(11, 19), wait = ms => new Promise(done => setTimeout(done, ms));
const { agentAddress } = await devnet.ask(OWNER, 'GET', '/api/agent/identity');
const create = async slug => {
  const id = `${agentAddress.toLowerCase()}/${slug}`;
  const made = await devnet.settled(OWNER, 'POST', '/api/context-graph/create', { id, name: slug, accessPolicy: 0, publishPolicy: 1, register: true });
  if (made.status !== 200 || !made.json?.onChainId) throw new Error(`${slug} was not registered: ${made.status} ${made.text?.slice(0, 300)}`);
  return id;
};
const subscribe = async id => {
  const answer = await devnet.settled(FOLLOWER, 'POST', '/api/context-graph/subscribe', { contextGraphId: id, includeSharedMemory: true });
  if (answer.status !== 200) throw new Error(`no subscription to ${id}: ${answer.status} ${answer.text?.slice(0, 300)}`);
};
const follows = async () => (await devnet.ask(FOLLOWER, 'GET', '/api/replication/cursors')).cursors.length;
const client = await devnet.client(OWNER), wanted = [];
for (let i = 1; i <= targets; i++) {
  const id = await create(`target-${stamp}-${i}`), subject = `urn:new-follower:${stamp}:${i}`;
  await publishOne({ client, name: `asset-${i}`, contextGraphId: id, receipt: hash => minedTransaction(rpc, hash),
    quads: [{ subject, predicate, object: JSON.stringify(`published ${i}`), graph: '' }] });
  wanted.push({ id, subject });
}
console.log(`${now()} ${targets} graphs with a published asset each`);
for (let i = 1; i <= fillers; i++) await subscribe(await create(`filler-${stamp}-${i}`));
await wait(120_000);
console.log(`${now()} node ${FOLLOWER} follows ${await follows()} graphs`);
const took = [];
for (const { id, subject } of wanted) {
  const since = Date.now(); let last = 'nothing yet', arrived;
  await subscribe(id);
  while (arrived === undefined && Date.now() - since < seconds * 1000) {
    const { rows, error } = await devnet.rows(FOLLOWER, { contextGraphId: id, view: 'verifiable-memory', sparql: `SELECT ?v WHERE { <${subject}> <${predicate}> ?v }` });
    if (error) last = String(error).slice(0, 160); else if (rows.length > 0) arrived = Math.round((Date.now() - since) / 1000); else last = 'no row';
    if (arrived === undefined) await wait(1000);
  }
  took.push(arrived); console.log(`${now()} ${id.split('/')[1]}: ${arrived === undefined ? `FAIL not after ${seconds} s (${last})` : `${arrived} s`}`);
}
console.log(`seconds: ${took.map(t => t ?? '-').join(' ')}; node ${FOLLOWER} follows ${await follows()} graphs`);
const late = took.filter(t => t === undefined).length;
console.log(late ? `FAIL=${late}` : 'PASS=1 all arrived'); process.exit(late ? 1 : 0);
