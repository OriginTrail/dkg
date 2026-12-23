// Starts an MCP server over stdio with the MCP SDK client and requires a
// clean start: a valid initialize handshake, an answered ping, and a server
// that stays up until it is shut down. The SDK client validates replies
// against their schemas and applies the deadline to each request. This module
// owns the process, so it also sees what the SDK's client transport hides: an
// unterminated last line on stdout, and the exit status. Anything on stdout
// that isn't a valid JSON-RPC message fails the check. stderr is passed
// through, so ordinary server logging is fine. Types are checked JSDoc.
import { spawn } from 'node:child_process';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
// The SDK's stream-based stdio transport. Its framing is the same in both
// directions, so here it reads the server's stdout and writes its stdin.
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';

const STOP_MS = 2_000;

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
  // Windows starts `npx` through npx.cmd, which needs a shell.
  const needsShell = process.platform === 'win32' && !/\.exe$/i.test(command);
  const child = spawn(needsShell ? label : command, needsShell ? [] : args, {
    env: { ...process.env, ...env },
    stdio: ['pipe', 'pipe', 'inherit'],
    shell: needsShell,
    windowsHide: true,
  });
  const client = new Client({ name: 'dkg-mcp-registry-check', version: '1.0.0' });
  /** @type {Error[]} */
  const errors = [];
  client.onerror = (err) => errors.push(err);

  let endedOnNewline = true;
  child.stdout.on('data', (/** @type {Buffer} */ chunk) => {
    if (chunk.length) endedOnNewline = chunk[chunk.length - 1] === 0x0a;
  });
  child.stdin.on('error', () => {}); // The server has gone: reported through its exit.
  /** @type {Promise<string>} */
  const exited = new Promise((resolve) => {
    child.once('error', (err) => resolve(err.message));
    child.once('close', (code, signal) => resolve(code === 0 ? '' : `server exited with ${signal ? `signal ${signal}` : `code ${code}`}`));
  });
  // Rejects any request still waiting when the server goes.
  void exited.then(() => client.close());

  /** @returns {Promise<boolean>} */
  const exitsInTime = () => new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), STOP_MS);
    void exited.then(() => {
      clearTimeout(timer);
      resolve(true);
    });
  });
  // Ends stdin, as MCP clients do, and falls back to signals. Returns the
  // failed exit of a server that stopped by itself, otherwise ''.
  const stop = async () => {
    child.stdin.end();
    if (await exitsInTime()) return exited;
    child.kill('SIGTERM');
    if (await exitsInTime()) return '';
    child.kill('SIGKILL');
    await exitsInTime();
    child.stdout.destroy();
    return '';
  };

  try {
    await client.connect(new StdioServerTransport(child.stdout, child.stdin), { timeout: timeoutMs });
    await client.ping({ timeout: timeoutMs });
    const info = client.getServerVersion();
    if (!info?.name) throw new Error('initialize reply has no serverInfo.name');
    if (child.exitCode !== null) throw new Error(`server exited with code ${child.exitCode} before it was shut down`);
    // The client stays connected, so output up to the exit is checked too.
    const failedExit = await stop();
    if (failedExit) throw new Error(failedExit);
    if (errors.length) throw errors[0];
    if (!endedOnNewline) throw new Error('stdout ended with an unterminated message');
    return info;
  } catch (err) {
    await stop();
    throw new Error(`${label}: start-up check failed: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
  } finally {
    await client.close();
  }
}
