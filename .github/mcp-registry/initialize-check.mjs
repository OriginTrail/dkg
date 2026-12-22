// Starts an MCP server over stdio with the MCP SDK client and requires a
// valid initialize handshake. The SDK owns framing and validates the reply
// against the initialize result schema.
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

export async function checkInitialize({ command, args = [], env = {}, timeoutMs = 120_000 }) {
  const transport = new StdioClientTransport({
    command,
    args,
    env: { ...process.env, ...env },
    stderr: 'inherit',
  });
  const client = new Client({ name: 'dkg-mcp-registry-check', version: '1.0.0' });
  let timer;
  let closed;
  const exited = new Promise((_, reject) => {
    closed = () => reject(new Error(`${command} ${args.join(' ')} exited before completing initialize`));
  });
  transport.onclose = () => closed();
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`no initialize reply within ${timeoutMs} ms`)), timeoutMs);
  });
  try {
    await Promise.race([client.connect(transport), exited, timeout]);
    const info = client.getServerVersion();
    if (!info?.name) throw new Error('initialize reply has no serverInfo.name');
    return info;
  } finally {
    clearTimeout(timer);
    transport.onclose = undefined;
    await client.close().catch(() => {});
  }
}
