// Starts an MCP server over stdio with the MCP SDK client and requires a
// clean start: a valid initialize handshake, an answered ping, and a server
// that stays up until it is shut down. The SDK client validates replies
// against their schemas and applies the deadline to each request. This module
// owns the process, so it also sees what the SDK's client transport hides: an
// unterminated last line on stdout, and the exit status. Anything on stdout
// that isn't a valid JSON-RPC message fails the check. stderr is passed
// through, so ordinary server logging is fine. Types are checked JSDoc.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
// The SDK's stream-based stdio transport. Its framing is the same in both
// directions, so here it reads the server's stdout and writes its stdin.
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';

const STOP_MS = 2_000;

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
 * Starts a server and owns its whole process tree: with `npx`, the server is
 * a child of the process started here.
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
  /**
   * Resolves once the process has exited and its stdout is closed, which
   * includes any descendant that inherited it.
   * @type {Promise<string>}
   */
  const closed = new Promise((resolve) => {
    let error = '';
    child.once('error', (err) => (error = err.message));
    child.once('close', (code, signal) => resolve(error || (code === 0 ? '' : `server exited with ${signal ? `signal ${signal}` : `code ${code}`}`)));
  });
  /** @param {NodeJS.Signals} signal */
  const signalTree = (signal) => {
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
  /** @returns {Promise<boolean>} */
  const closesInTime = () => new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), STOP_MS);
    void closed.then(() => {
      clearTimeout(timer);
      resolve(true);
    });
  });
  /**
   * Ends stdin, as MCP clients do, then falls back to signals. `exitError` is
   * the failed exit of a server that stopped by itself, otherwise ''.
   * @returns {Promise<{ stopped: boolean, exitError: string }>}
   */
  const shutdown = async () => {
    child.stdin.end();
    if (await closesInTime()) {
      if (!windows) signalTree('SIGKILL'); // Any descendant that let go of stdout.
      return { stopped: true, exitError: await closed };
    }
    for (const signal of /** @type {const} */ (['SIGTERM', 'SIGKILL'])) {
      signalTree(signal);
      if (await closesInTime()) {
        if (!windows) signalTree('SIGKILL');
        return { stopped: true, exitError: '' };
      }
    }
    child.stdout.destroy();
    child.unref();
    return { stopped: false, exitError: '' };
  };
  return { child, closed, shutdown };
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
  const label = [command, ...args].join(' ');
  const { child, closed, shutdown } = startServer(command, args, env);
  let endedOnNewline = true;
  child.stdout.on('data', (/** @type {Buffer} */ chunk) => {
    if (chunk.length) endedOnNewline = chunk[chunk.length - 1] === 0x0a;
  });
  const client = new Client({ name: 'dkg-mcp-registry-check', version: '1.0.0' });
  /** @type {Error[]} */
  const errors = [];
  client.onerror = (err) => errors.push(err);
  // The client stays connected until the server has gone, so all output is
  // checked. Closing it then rejects any request still waiting.
  const disconnected = closed.then(() => client.close());

  /** @type {string | undefined} */
  let failure;
  try {
    await client.connect(new StdioServerTransport(child.stdout, child.stdin), { timeout: timeoutMs });
    await client.ping({ timeout: timeoutMs });
    if (child.exitCode !== null) failure = `server exited with code ${child.exitCode} before it was shut down`;
  } catch (err) {
    failure = err instanceof Error ? err.message : String(err);
  }
  const info = client.getServerVersion();
  const { stopped, exitError } = await shutdown();
  await (stopped ? disconnected : client.close());
  failure ||= exitError || errors[0]?.message;
  if (!failure && !endedOnNewline) failure = 'stdout ended with an unterminated message';
  if (!failure && !info?.name) failure = 'initialize reply has no serverInfo.name';
  if (!stopped) failure = `${failure ? `${failure}. Also, ` : ''}could not confirm that the server stopped`;
  if (failure || !info) throw new Error(`${label}: start-up check failed: ${failure}`);
  return info;
}
