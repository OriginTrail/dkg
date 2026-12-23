// Usage: node smoke.mjs <server.json>
// Launches the npm package that server.json lists, exactly as MCP clients do
// (`npx` through the npm bin symlink), with an empty DKG home and no DKG node,
// and requires a valid initialize handshake.
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkInitialize } from './initialize-check.mjs';
import { releaseTarget } from './manifest.mjs';

const [manifest] = process.argv.slice(2);
if (!manifest) {
  console.error('usage: node smoke.mjs <server.json>');
  process.exit(2);
}
const { spec } = releaseTarget(JSON.parse(readFileSync(manifest, 'utf8')));
const home = mkdtempSync(join(tmpdir(), 'dkg-home-'));
const info = await checkInitialize({
  command: 'npx',
  args: ['--yes', spec],
  env: { DKG_HOME: home, DKG_API: 'http://127.0.0.1:9' },
});
console.log(`OK ${spec} completed initialize as ${JSON.stringify(info)}`);
