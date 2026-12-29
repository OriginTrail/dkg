// What the devnet scripts written in Node share: the checks they count and the
// node they talk to.
import { spawnSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { brief, openDevnet, waitFor } from './member-sharing/devnet.mjs';
import { parseObservation } from './qa/query-observation.mjs';

export const REPO_ROOT = resolve(fileURLToPath(import.meta.url), '../../..');
export const bare = cell => String(cell !== null && typeof cell === 'object' ? cell.value ?? '' : cell ?? '').replace(/^<|>$/g, '');

/** Counts checks. A check passes when its work returns, with what it saw, and fails when it throws. */
export function checkRun(print = console.log) {
  let passed = 0, failed = 0;
  return {
    async check(name, work) {
      try {
        const seen = await work();
        passed += 1;
        print(`  PASS: ${name}${seen ? ` (${seen})` : ''}`);
        return true;
      } catch (error) {
        failed += 1;
        print(`  FAIL: ${name}: ${error?.message ?? error}`);
        return false;
      }
    },
    /** The exit code: 0 only when something was checked and nothing failed. */
    finish() {
      print(`${passed} passed, ${failed} failed`);
      return passed > 0 && failed === 0 ? 0 : 1;
    },
  };
}

/** Waits until `look` answers { ok: true }; throws with what it saw last. */
export async function until(look, seconds, everyMs = 2000) {
  const last = await waitFor(look, seconds * 1000, everyMs);
  if (!last.ok) throw new Error(`not within ${seconds}s, last seen: ${last.why}`);
  return last;
}

/** Runs every step of a clean-up, whatever the ones before did; then throws with all that failed. */
export async function everyStep(steps) {
  const failed = [];
  for (const step of steps) {
    try { await step(); } catch (error) { failed.push(error?.message ?? String(error)); }
  }
  if (failed.length > 0) throw new Error(failed.join('; '));
}

/** The devnet of the environment, with the reads and the client the scripts need. */
export function devnetFromEnv(env = process.env) {
  const devnet = openDevnet({ repoRoot: REPO_ROOT, dir: env.DEVNET_DIR || join(REPO_ROOT, '.devnet'),
    apiPortBase: Number(env.API_PORT_BASE || 9201), libp2pPortBase: Number(env.LIBP2P_PORT_BASE || 10001) });
  return {
    ...devnet,
    /** The answer to a request, which is repeated only while the node marks its refusal as retryable. */
    async settled(node, method, path, body, seconds = 180, everyMs = 2000) {
      const { answer } = await until(async () => {
        const now = await devnet.api(node, method, path, body, { timeoutMs: 180_000 });
        return { ok: !(now.status >= 400 && now.json?.retryable === true), answer: now, why: `node ${node} ${method} ${path}: ${brief(now)}` };
      }, seconds, everyMs);
      return answer;
    },
    /** One request that has to answer with HTTP 200; its body. */
    async ask(node, method, path, body) {
      const answer = await devnet.api(node, method, path, body, { timeoutMs: 180_000 });
      if (answer.status !== 200) throw new Error(`node ${node} ${method} ${path}: ${brief(answer)}`);
      return answer.json;
    },
    /** The rows of a query, or { error }: an answer that can't be read is never an empty one. */
    async rows(node, query) {
      const answer = await devnet.api(node, 'POST', '/api/query', query, { timeoutMs: 30_000 });
      const read = parseObservation({ transportExit: answer.status === 0 ? 1 : 0, httpStatus: answer.status, body: answer.text,
        format: 'api', mode: 'bindings', binding: null });
      return read.outcome === 'PASS' ? { rows: read.rows } : { error: `${read.reason}, ${brief(answer)}` };
    },
    /**
     * How often a graph pattern matches in the store of a node, past the access
     * rules of its API, which leaves out private graphs. A store that can't be
     * read, or that is empty, throws.
     */
    stored(node, pattern) {
      const read = spawnSync('bash', ['-c', 'source "$HELPERS" && devnet_storage_query "$DEVNET" "$@"', 'stored',
        String(devnet.nodePorts(node)[0]), `SELECT ?g WHERE { GRAPH ?g { ${pattern} } }`, 'g', 'rows'], { encoding: 'utf8', timeout: 120_000,
        env: { ...process.env, HELPERS: join(REPO_ROOT, 'scripts/devnet-observation-helpers.sh'), DEVNET: devnet.dir } });
      const count = read.stdout?.trim();
      if (read.status !== 0 || !/^\d+$/.test(count)) throw new Error(`the store of node ${node} could not be read: ${String(read.stderr || read.error).trim().slice(-300)}`);
      return Number(count);
    },
    /**
     * Connects a node to another one by its address, as nothing else does it for
     * two Edges: a peer ID alone can't be looked up in a local network.
     */
    async connect(node, other, seconds = 60) {
      const multiaddr = devnet.multiaddrOf(other);
      if (!multiaddr) throw new Error(`node ${other} has no saved address`);
      await until(async () => {
        const answer = await devnet.api(node, 'POST', '/api/connect', { multiaddr });
        return { ok: answer.json?.connected === true, why: `node ${node} to node ${other}: ${brief(answer)}` };
      }, seconds, 5000);
    },
    /** The CLI's own client of a node. */
    async client(node) {
      const { ApiClient } = await import(pathToFileURL(join(REPO_ROOT, 'packages/cli/dist/api-client.js')).href);
      return ApiClient.connect({ connection: { home: devnet.nodeDir(node), port: 'home' } });
    },
  };
}
