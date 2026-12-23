// Usage: node promotion.mjs check <server.json>
//        node promotion.mjs publish <server.json> <mcp-publisher>
// Both require the npm version the listing installs to be on "latest".
// `publish` then makes one publish attempt. See publish-listing.mjs.
import { spawnSync } from 'node:child_process';
import { readReleaseTarget } from './manifest.mjs';
import { publishListing, requireLatest } from './publish-listing.mjs';

const [mode, file, publisher, ...rest] = process.argv.slice(2);
if (mode === 'check' && file && !publisher) {
  await requireLatest(readReleaseTarget(file));
} else if (mode === 'publish' && file && publisher && !rest.length) {
  const run = await publishListing(file, (args) => spawnSync(publisher, args, { stdio: 'inherit' }));
  if (run.error) throw run.error;
  process.exitCode = run.status ?? 1;
} else {
  console.error('usage: node promotion.mjs check <server.json>\n       node promotion.mjs publish <server.json> <mcp-publisher>');
  process.exitCode = 2;
}
