// Usage: node promoted.mjs <server.json>
// Fails unless the npm package the listing installs has been promoted: its
// "latest" dist-tag must point at the listing's exact version. Run before
// listing a release, so a canary-only version is never listed.
import { readFileSync } from 'node:fs';
import { assertPromoted, npmPackageSpec, PROMOTED_DIST_TAG } from './manifest.mjs';

const [file] = process.argv.slice(2);
if (!file) {
  console.error('usage: node promoted.mjs <server.json>');
  process.exit(2);
}
const spec = npmPackageSpec(JSON.parse(readFileSync(file, 'utf8')));
const at = spec.lastIndexOf('@');
const name = spec.slice(0, at);
const version = spec.slice(at + 1);
const response = await fetch(`https://registry.npmjs.org/-/package/${name.replace('/', '%2F')}/dist-tags`);
if (!response.ok) throw new Error(`npm dist-tags for ${name}: HTTP ${response.status}`);
assertPromoted(await response.json(), name, version);
console.log(`${spec} is on npm dist-tag "${PROMOTED_DIST_TAG}"`);
