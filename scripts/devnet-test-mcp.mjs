#!/usr/bin/env node
//
// The MCP server against a node of a running devnet, started the way an MCP
// client starts it: the built executable, on its standard input and output, with
// the node's home folder and nothing else.
//
//   scripts/devnet-test-mcp.mjs [<node>]     (default: 5)
//
//   1. It starts and lists its tools.
//   2. dkg_status answers with the peer ID that the node itself gives.
//   3. dkg_list_context_graphs lists devnet-test. The node answers that only to
//      a caller with its token, which the server has to find by itself.
//
// Exit code: 0 when every check passed, else 1.
// Env: DEVNET_DIR, API_PORT_BASE.
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { checkRun, devnetFromEnv, REPO_ROOT } from './lib/devnet-check-run.mjs';

const node = Number(process.argv[2] ?? 5);
const server = join(REPO_ROOT, 'packages/mcp-dkg');
const fromSdk = async file => import(pathToFileURL(createRequire(join(server, 'package.json')).resolve(`@modelcontextprotocol/sdk/client/${file}`)).href);
const { Client } = await fromSdk('index.js');
const { StdioClientTransport } = await fromSdk('stdio.js');

const devnet = devnetFromEnv();
const { check, finish } = checkRun();
const client = new Client({ name: 'devnet-test-mcp', version: '1.0.0' });
// The transport hands on only this and the likes of PATH, so no other node's address or token.
const transport = new StdioClientTransport({ command: process.execPath, args: [join(server, 'dist/index.js')],
  env: { DKG_HOME: devnet.nodeDir(node) }, stderr: 'inherit' });

/** The text a tool answers with. */
async function call(name, args = {}) {
  const { isError, content } = await client.callTool({ name, arguments: args });
  const text = content.map(part => part.text ?? '').join('\n');
  if (isError) throw new Error(text.slice(0, 300));
  return text;
}

try {
  const started = await check(`the server starts with the home of node ${node} and lists its tools`, async () => {
    await client.connect(transport);
    const names = (await client.listTools()).tools.map(tool => tool.name);
    const missing = ['dkg_status', 'dkg_list_context_graphs', 'dkg_query', 'dkg_knowledge_asset_create'].filter(name => !names.includes(name));
    if (missing.length > 0) throw new Error(`without ${missing.join(', ')} among ${names.length} tools`);
    return `${names.length} tools`;
  });
  if (started) {
    await check(`dkg_status answers with the peer ID of node ${node}`, async () => {
      const { peerId } = await devnet.ask(node, 'GET', '/api/agent/identity');
      const text = await call('dkg_status');
      if (!peerId || !text.includes(`"peerId": "${peerId}"`)) throw new Error(`not ${peerId}: ${text.slice(0, 300)}`);
    });
    await check('dkg_list_context_graphs lists devnet-test', async () => {
      const text = await call('dkg_list_context_graphs', { scope: 'all' });
      if (!text.includes('**devnet-test**')) throw new Error(text.slice(0, 300));
    });
  }
} finally {
  await client.close();
}
process.exitCode = finish();
