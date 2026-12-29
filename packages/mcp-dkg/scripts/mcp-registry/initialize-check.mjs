// Starts an MCP server over stdio with the MCP SDK client and requires a
// clean start: a valid initialize handshake, an answered ping, and a server
// that stays up until it is shut down. The SDK client validates replies
// against their schemas and applies the deadline to each request. The
// process belongs to spawnOwnedTree, not to the SDK's client transport, which
// hides an unterminated last line on stdout and the exit status. Anything on stdout
// that isn't a valid JSON-RPC message fails the check. stderr is passed
// through, so ordinary server logging is fine. Types are checked JSDoc.
import { setTimeout as delay } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
// The SDK's stream-based stdio transport. Its framing is the same in both
// directions, so here it reads the server's stdout and writes its stdin.
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { spawnOwnedTree } from '../../../../scripts/testing/owned-process.mjs';

const STOP_MS = 2_000;
// How long the server must stay up after it answers ping.
const STAY_UP_MS = 1_000;
// Deadline for the second ping, from a server that has already started.
const SECOND_PING_MS = 5_000;

/**
 * @typedef {object} InitializeCheckOptions
 * @property {string} command Executable to start, for example `npx` or `process.execPath`.
 * @property {string[]} [args]
 * @property {Record<string, string>} [env] Added to the current environment.
 * @property {string} [cwd] Working folder of the server. Default: the current one.
 * @property {number} [timeoutMs] Deadline for each MCP request (initialize, then ping). Default 120000.
 */

/**
 * @param {InitializeCheckOptions} options
 * @returns {Promise<NonNullable<ReturnType<Client['getServerVersion']>>>}
 */
export async function checkInitialize({ command, args = [], env = {}, cwd, timeoutMs = 120_000 }) {
  // Stops the server by ending stdin, as MCP clients do, then with signals to
  // the whole tree: with `npx`, the server is a child of the started process.
  const owner = spawnOwnedTree(command, args, {
    cwd,
    env: { ...process.env, ...env },
    stdio: ['pipe', 'pipe', 'inherit'],
  }, { label: 'server', stdinGraceMs: STOP_MS, graceMs: STOP_MS, killTimeoutMs: STOP_MS });
  const { child } = owner;
  child.stdin.on('error', () => {}); // The server has gone: reported through its exit.
  const client = new Client({ name: 'dkg-mcp-registry-check', version: '1.0.0' });
  /** @type {Error[]} */
  const errors = [];
  client.onerror = (err) => errors.push(err);
  try {
    // Fails, and stops the server, if it closes before this returns.
    const info = await owner.ready(async ({ signal }) => {
      await client.connect(new StdioServerTransport(child.stdout, child.stdin), { timeout: timeoutMs });
      await client.ping({ timeout: timeoutMs });
      const server = client.getServerVersion();
      if (!server?.name) throw new Error('initialize reply has no serverInfo.name');
      await delay(STAY_UP_MS, undefined, { signal });
      if (child.stdout.readableEnded) throw new Error('server closed its stdout');
      // A launcher can hold stdout open for a server that no longer answers.
      await client.ping({ timeout: SECOND_PING_MS });
      return server;
    }, { timeoutMs: 2 * timeoutMs + 2 * STAY_UP_MS + SECOND_PING_MS });
    // The client stays connected until the server has gone, so all its output
    // is checked.
    await owner.stop();
    const { code, signal } = await owner.closed;
    if (!owner.signalled && code !== 0) throw new Error(`server exited with ${signal ? `signal ${signal}` : `code ${code}`} at shutdown`);
    if (errors.length) throw errors[0];
    if (owner.stdout && !owner.stdout.endsWith('\n')) throw new Error('stdout ended with an unterminated message');
    return info;
  } catch (err) {
    throw new Error(`${[command, ...args].join(' ')}: start-up check failed: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
  } finally {
    await client.close();
  }
}
