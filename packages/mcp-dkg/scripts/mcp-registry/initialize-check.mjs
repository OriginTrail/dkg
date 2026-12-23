// Starts an MCP server over stdio with the MCP SDK client and requires a
// clean start: a valid initialize handshake, an answered ping, and a server
// that stays up until it is shut down. The SDK client validates replies
// against their schemas and applies the deadline to each request. The
// process belongs to ownProcess, not to the SDK's client transport, which
// hides an unterminated last line on stdout and the exit status. Anything on stdout
// that isn't a valid JSON-RPC message fails the check. stderr is passed
// through, so ordinary server logging is fine. Types are checked JSDoc.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
// The SDK's stream-based stdio transport. Its framing is the same in both
// directions, so here it reads the server's stdout and writes its stdin.
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { ownProcess } from '../../../../scripts/testing/owned-process.mjs';

const STOP_MS = 2_000;
// How long the server must stay up after it answers ping.
const STAY_UP_MS = 1_000;

/**
 * Windows has npx only as a batch file, which needs a shell. Run the script
 * behind it with Node instead, so arguments are never shell text.
 * @param {string} command
 * @param {string[]} args
 * @returns {[string, string[]]}
 */
function withoutShell(command, args) {
  if (process.platform !== 'win32' || command !== 'npx') return [command, args];
  const cli = (process.env.PATH ?? '').split(delimiter).map((dir) => join(dir, 'node_modules/npm/bin/npx-cli.js')).find(existsSync);
  if (!cli) throw new Error('npx was not found on PATH');
  return [process.execPath, [cli, ...args]];
}

/**
 * Starts a server that ownProcess stops by ending stdin, as MCP clients do,
 * then with signals to the whole process tree: with `npx`, the server is a
 * child of the process started here.
 * @param {string} command
 * @param {string[]} args
 * @param {Record<string, string>} env
 */
function startServer(command, args, env) {
  const windows = process.platform === 'win32';
  const child = spawn(...withoutShell(command, args), {
    env: { ...process.env, ...env },
    stdio: ['pipe', 'pipe', 'inherit'],
    detached: !windows, // Its own process group, so signals reach every descendant.
    windowsHide: true,
  });
  child.stdin.on('error', () => {}); // The server has gone: reported through its exit.
  let signalled = false;
  /** @param {NodeJS.Signals} signal */
  const signalTree = (signal) => {
    signalled = true;
    if (!child.pid) return;
    if (windows) {
      spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
      return;
    }
    try {
      process.kill(-child.pid, signal);
    } catch (err) {
      if (/** @type {NodeJS.ErrnoException} */ (err).code !== 'ESRCH') throw err; // ESRCH: all gone.
    }
  };
  const owner = ownProcess(child, { label: 'server', stdinGraceMs: STOP_MS, graceMs: STOP_MS, killTimeoutMs: STOP_MS, kill: signalTree });
  return {
    child,
    owner,
    /** Stops the server and fails if it stopped with an error by itself. */
    async stop() {
      await owner.stop();
      const { code, signal } = await owner.closed;
      if (!signalled && code !== 0) throw new Error(`server exited with ${signal ? `signal ${signal}` : `code ${code}`} at shutdown`);
    },
    /** Ends any descendant that let go of stdout, which the owner can't see. */
    sweep() {
      if (!windows) signalTree('SIGKILL');
    },
  };
}

/**
 * @typedef {object} InitializeCheckOptions
 * @property {string} command Executable to start, for example `npx` or `process.execPath`.
 * @property {string[]} [args]
 * @property {Record<string, string>} [env] Added to the current environment.
 * @property {number} [timeoutMs] Deadline for each MCP request (initialize, then ping). Default 120000.
 */

/**
 * @param {InitializeCheckOptions} options
 * @returns {Promise<NonNullable<ReturnType<Client['getServerVersion']>>>}
 */
export async function checkInitialize({ command, args = [], env = {}, timeoutMs = 120_000 }) {
  const { child, owner, stop, sweep } = startServer(command, args, env);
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
      return server;
    }, { timeoutMs: 2 * timeoutMs + 2 * STAY_UP_MS });
    // The client stays connected until the server has gone, so all its output
    // is checked.
    await stop();
    if (errors.length) throw errors[0];
    if (owner.stdout && !owner.stdout.endsWith('\n')) throw new Error('stdout ended with an unterminated message');
    return info;
  } catch (err) {
    throw new Error(`${[command, ...args].join(' ')}: start-up check failed: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
  } finally {
    sweep();
    await client.close();
  }
}
