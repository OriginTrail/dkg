// Usage: node publish.mjs <server.json> <mcp-publisher> [leading args...]
// Checks that the listed version is on npm "latest", then makes one publish
// attempt. If "latest" has moved, the publisher is never started.
//
// --retry-timeout=0 turns off mcp-publisher's own retries (up to 4 minutes by
// default), which would rely on this check after "latest" may have moved. To
// retry, run this script again.
// --skip-existing makes a rerun succeed when this exact listing is already
// active, for example if the first run lost the response. A listing for this
// version with different content still fails.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { requirePromoted } from './require-promoted.mjs';

const [file, publisher, ...leadingArgs] = process.argv.slice(2);
if (!file || !publisher) {
  console.error('usage: node publish.mjs <server.json> <mcp-publisher> [leading args...]');
  process.exit(2);
}
await requirePromoted(JSON.parse(readFileSync(file, 'utf8')));
const run = spawnSync(publisher, [...leadingArgs, 'publish', '--skip-existing', '--retry-timeout=0', file], { stdio: 'inherit' });
if (run.error) throw run.error;
process.exitCode = run.status ?? 1;
