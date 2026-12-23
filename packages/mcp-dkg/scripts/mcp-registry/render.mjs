// Usage: node render.mjs <version> <server.json> <out.json>
// Writes <version> into every version field of the listing. Nothing is
// written unless the version and the listing's npm entry are valid.
import { readFileSync, writeFileSync } from 'node:fs';
import { releaseTarget, renderServerJson } from './manifest.mjs';

const [version, input, output] = process.argv.slice(2);
if (!version || !input || !output) {
  console.error('usage: node render.mjs <version> <server.json> <out.json>');
  process.exit(2);
}
const listing = renderServerJson(JSON.parse(readFileSync(input, 'utf8')), version);
writeFileSync(output, `${JSON.stringify(listing, null, 2)}\n`);
console.log(`${output}: listing ${listing.version}, installs ${releaseTarget(listing).spec}`);
