// Usage: node smoke.mjs <server.json>
// Launches the npm package that server.json lists, exactly as MCP clients do
// (`npx` through the npm bin symlink), with an empty DKG home and no DKG node,
// and requires a clean MCP start (initialize-check.mjs).
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { checkInitialize } from './initialize-check.mjs';
import { launchCommand } from './manifest.mjs';

/**
 * Windows has npx only as a batch file, which needs a shell. Run the script
 * behind it with Node instead, so arguments are never shell text.
 * @param {string[]} args
 * @returns {{ command: string, args: string[] }}
 */
function npx(args) {
  if (process.platform !== 'win32') return { command: 'npx', args };
  const cli = (process.env.PATH ?? '').split(delimiter).map((dir) => join(dir, 'node_modules/npm/bin/npx-cli.js')).find(existsSync);
  if (!cli) throw new Error('npx was not found on PATH');
  return { command: process.execPath, args: [cli, ...args] };
}

const [manifest] = process.argv.slice(2);
if (!manifest) {
  console.error('usage: node smoke.mjs <server.json>');
  process.exit(2);
}
const { command, args } = launchCommand(JSON.parse(readFileSync(manifest, 'utf8')));
const home = mkdtempSync(join(tmpdir(), 'dkg-home-'));
const info = await checkInitialize({
  ...npx(args),
  env: { DKG_HOME: home, DKG_API: 'http://127.0.0.1:9' },
});
console.log(`OK ${command} ${args.join(' ')} completed initialize as ${JSON.stringify(info)}`);
