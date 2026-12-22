// Starts an MCP server over stdio with the MCP SDK client and requires a
// clean start: a valid initialize handshake, then an answered ping, so a
// server that fails on the `initialized` notification can't pass. The SDK
// owns framing, validates replies against their schemas, applies the
// deadline to each request and rejects a request if the server exits.
// Anything on stdout that isn't a valid JSON-RPC message (the SDK reports it
// as a transport error) fails the check too. stderr is passed through, so
// ordinary server logging is fine. Types are checked JSDoc.
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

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
  const transport = new StdioClientTransport({
    command,
    args,
    env: /** @type {Record<string, string>} */ ({ ...process.env, ...env }),
    stderr: 'inherit',
  });
  const client = new Client({ name: 'dkg-mcp-registry-check', version: '1.0.0' });
  /** @type {Error[]} */
  const transportErrors = [];
  client.onerror = (err) => transportErrors.push(err);
  try {
    await client.connect(transport, { timeout: timeoutMs });
    await client.ping({ timeout: timeoutMs });
    if (transportErrors.length) throw transportErrors[0];
    const info = client.getServerVersion();
    if (!info?.name) throw new Error('initialize reply has no serverInfo.name');
    return info;
  } catch (err) {
    throw new Error(`${label}: start-up check failed: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
  } finally {
    await client.close().catch(() => {});
  }
}
