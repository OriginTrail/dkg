// Usage: node promoted.mjs <server.json>
// Fails unless the npm package the listing installs has been promoted: its
// "latest" dist-tag must point at the listing's exact version. Reads the same
// registry endpoint `npm dist-tag ls` uses, from the registry in
// npm_config_registry (default https://registry.npmjs.org/). Needs no npm
// CLI, so it runs the same on every platform and adds no child process to
// the job that holds the OIDC token.
import { readFileSync } from 'node:fs';
import { assertPromoted, npmEntry, PROMOTED_DIST_TAG } from './manifest.mjs';

const [file] = process.argv.slice(2);
if (!file) {
  console.error('usage: node promoted.mjs <server.json>');
  process.exit(2);
}
const { identifier, version } = npmEntry(JSON.parse(readFileSync(file, 'utf8')));
if (!version) throw new Error(`the npm entry for ${identifier} has no version`);
const registry = new URL(process.env.npm_config_registry || process.env.NPM_CONFIG_REGISTRY || 'https://registry.npmjs.org/');
if (!['http:', 'https:'].includes(registry.protocol) || registry.username || registry.password || registry.search || registry.hash) {
  throw new Error('npm registry URL must be http(s) without credentials, query or fragment');
}
// Scoped names are requested as @scope%2Fname, as npm does.
const url = new URL(`-/package/${identifier.replace('/', '%2F')}/dist-tags`, registry.href.endsWith('/') ? registry : `${registry.href}/`);
const response = await fetch(url);
if (!response.ok) throw new Error(`npm dist-tags for ${identifier}: HTTP ${response.status}`);
assertPromoted(await response.json(), identifier, version);
console.log(`${identifier}@${version} is on npm dist-tag "${PROMOTED_DIST_TAG}"`);
