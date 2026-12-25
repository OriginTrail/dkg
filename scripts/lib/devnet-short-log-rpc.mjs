// RPC endpoints in front of the devnet's chain that know only its newest logs,
// as public endpoints do. A probe can switch each of them off and on:
//
//   node scripts/lib/devnet-short-log-rpc.mjs <blocks> <control port> <endpoint port> [<endpoint port> …]
//
// An endpoint refuses every eth_getLogs that begins more than <blocks> blocks
// below the head, with the error that such endpoints give, and hands everything
// else to http://127.0.0.1:$HARDHAT_PORT. On the control port:
//   GET /stats      what the endpoints were asked (JSON, see `stats`)
//   GET /down?0,1   nothing listens on these endpoints any more; open connections end
//   GET /up?0,1     they listen again
import http from 'node:http';
import { once } from 'node:events';
import { pathToFileURL } from 'node:url';

/** The refusal as packages/chain/test/helpers/fake-log-rpc.ts has it: HTTP 200 with this error. */
export const TOO_OLD = Object.freeze({ code: -32602, message: 'Archive requests require a personal token' });

const MULTICALL3 = '0xca11bde05977b3631167028862be2a173976ca11';
const AGGREGATE3 = '0x82ad56cb', COUNTER = 'ce5a4c70', NAME = '8ce6a5c1'; // getLatestContextGraphId(), getNameHash(uint256)

/** A lookup of graph names that takes one request: the registry's counter and the names, through Multicall3. */
export function isNameLookup({ method, params }) {
  const { to, data, input } = params?.[0] ?? {};
  const call = String(data ?? input ?? '').toLowerCase();
  return method === 'eth_call' && String(to).toLowerCase() === MULTICALL3
    && call.startsWith(AGGREGATE3) && call.includes(COUNTER) && call.includes(NAME);
}

/** The first block an eth_getLogs asks for. One that names a single block by its hash has none. */
export function firstBlock(filter, head) {
  if (filter?.blockHash) return head;
  const from = filter?.fromBlock ?? 'latest';
  if (from === 'earliest') return 0;
  return /^0x[0-9a-f]+$/i.test(from) ? Number(from) : head;
}

export async function startShortLogRpc({ upstream, blocks, ports, controlPort }) {
  const seen = { nameLookups: 0, sends: 0, sent: [] };
  const post = async (body) => {
    const response = await fetch(upstream, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { status: response.status, answer: await response.json() };
  };

  async function answerCalls(endpoint, body) {
    const calls = [body].flat();
    const logs = calls.filter(({ method }) => method === 'eth_getLogs');
    const head = logs.length ? Number((await post({ jsonrpc: '2.0', id: 1, method: 'eth_blockNumber', params: [] })).answer.result) : 0;
    if (!Number.isInteger(head)) throw new Error('the chain did not give its block number');
    const refused = new Map();
    for (const call of logs) {
      const from = firstBlock(call.params?.[0], head);
      if (head - from <= blocks) { endpoint.logsServed += 1; continue; }
      endpoint.logsRefused += 1;
      endpoint.oldestRefused = Math.min(endpoint.oldestRefused ?? from, from);
      refused.set(call, { jsonrpc: '2.0', id: call.id ?? null, error: TOO_OLD });
    }
    endpoint.requests += calls.length;
    seen.nameLookups += calls.filter(isNameLookup).length;
    const sends = new Set(calls.filter(({ method }) => method === 'eth_sendRawTransaction').map(({ id }) => id));
    seen.sends += sends.size;

    const passed = calls.filter((call) => !refused.has(call));
    const { status, answer } = passed.length ? await post(Array.isArray(body) ? passed : body) : { status: 200, answer: [] };
    const answers = [answer].flat();
    // The answer to a sent transaction is its hash.
    for (const { id, result } of answers) if (sends.has(id) && typeof result === 'string') seen.sent.push(result);
    const all = [...answers, ...refused.values()];
    return { status, answer: Array.isArray(body) ? all : all[0] };
  }

  const endpoints = ports.map((port) => ({ port, up: false, requests: 0, logsServed: 0, logsRefused: 0, oldestRefused: null }));
  const servers = endpoints.map((endpoint) => http.createServer(async (req, res) => {
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const { status, answer } = await answerCalls(endpoint, JSON.parse(Buffer.concat(chunks).toString('utf8')));
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(answer));
    } catch { res.destroy(); }
  }));
  const listen = async (server, port) => { server.listen(port, '127.0.0.1'); await once(server, 'listening'); return server.address().port; };
  const turn = {
    async up(index) {
      if (endpoints[index].up) return;
      endpoints[index].port = await listen(servers[index], endpoints[index].port);
      endpoints[index].up = true;
    },
    async down(index) {
      if (!endpoints[index].up) return;
      const closed = once(servers[index], 'close');
      servers[index].close();
      servers[index].closeAllConnections();
      await closed;
      endpoints[index].up = false;
    },
  };
  /** `sends` counts every attempt to send a transaction, `sent` has the hashes of the ones the chain took. */
  const stats = () => ({
    ...seen, sent: [...seen.sent], endpoints: endpoints.map((endpoint) => ({ ...endpoint })),
    logsServed: endpoints.reduce((sum, { logsServed }) => sum + logsServed, 0),
    logsRefused: endpoints.reduce((sum, { logsRefused }) => sum + logsRefused, 0),
  });

  const control = http.createServer(async (req, res) => {
    const { pathname, search } = new URL(req.url, 'http://127.0.0.1');
    const action = pathname.slice(1), wanted = search.slice(1).split(',').map(Number);
    try {
      if (Object.hasOwn(turn, action) && wanted.every((index) => search && endpoints[index])) {
        for (const index of wanted) await turn[action](index);
      } else if (action !== 'stats') {
        res.writeHead(404);
        return res.end();
      }
      res.end(JSON.stringify(stats()));
    } catch (error) {
      res.writeHead(500);
      res.end(error.message);
    }
  });
  for (const index of endpoints.keys()) await turn.up(index);
  const listening = await listen(control, controlPort); // Last: who reaches it finds every endpoint up.
  return {
    controlPort: listening, stats, ...turn,
    async stop() {
      for (const index of endpoints.keys()) await turn.down(index);
      const closed = once(control, 'close');
      control.close();
      control.closeAllConnections();
      await closed;
    },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [blocks, controlPort, ...ports] = process.argv.slice(2).map(Number);
  if (![blocks, controlPort, ...ports].every((value) => Number.isInteger(value) && value > 0) || ports.length === 0) {
    console.error('usage: devnet-short-log-rpc.mjs <blocks> <control port> <endpoint port> [<endpoint port> …]');
    process.exit(2);
  }
  await startShortLogRpc({ upstream: `http://127.0.0.1:${process.env.HARDHAT_PORT || 8545}`, blocks, ports, controlPort });
}
