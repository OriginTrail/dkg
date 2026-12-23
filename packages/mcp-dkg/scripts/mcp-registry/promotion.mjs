// Usage: node promotion.mjs check <server.json>
//        node promotion.mjs publish <server.json> <mcp-publisher> [leading args...]
// Both require the npm version the listing installs to be on the "latest"
// dist-tag: the stable release channel, and what `npx <package>` installs.
// `check` stops there. `publish` goes on to make one publish attempt, so if
// "latest" has moved, the publisher is never started.
//
// --retry-timeout=0 turns off mcp-publisher's own retries (up to 4 minutes by
// default), which would rely on this check after "latest" may have moved. To
// retry, run this command again.
// --skip-existing makes a rerun succeed when this exact listing is already
// active, for example if the first run lost the response. A listing for this
// version with different content still fails.
// publisher-check.mjs checks both flags against the pinned publisher.
import { spawnSync } from 'node:child_process';
import { readReleaseTarget } from './manifest.mjs';

const [mode, file, publisher, ...leadingArgs] = process.argv.slice(2);
if (!file || !(mode === 'check' ? !publisher : mode === 'publish' && publisher)) {
  console.error('usage: node promotion.mjs check <server.json>\n       node promotion.mjs publish <server.json> <mcp-publisher> [leading args...]');
  process.exit(2);
}

// The endpoint `npm dist-tag ls` reads, without the npm CLI, so this runs the
// same on every platform. Scoped names are requested as @scope%2Fname.
const target = readReleaseTarget(file);
const registry = new URL(process.env.npm_config_registry || process.env.NPM_CONFIG_REGISTRY || 'https://registry.npmjs.org/');
if (!['http:', 'https:'].includes(registry.protocol) || registry.username || registry.password || registry.search || registry.hash) {
  throw new Error('npm registry URL must be http(s) without credentials, query or fragment');
}
const base = registry.href.endsWith('/') ? registry.href : `${registry.href}/`;
const response = await fetch(new URL(`-/package/${target.identifier.replace('/', '%2F')}/dist-tags`, base));
if (!response.ok) throw new Error(`npm dist-tags for ${target.identifier}: HTTP ${response.status}`);
const { latest } = /** @type {Record<string, string | undefined>} */ (await response.json());
if (latest !== target.version) {
  throw new Error(`${target.spec} is not promoted: npm dist-tag "latest" is ${latest ?? 'unset'}. Promote it first (RELEASE_PROCESS.md section 6).`);
}
console.log(`${target.spec} is on npm dist-tag "latest"`);

if (mode === 'publish') {
  const run = spawnSync(publisher, [...leadingArgs, 'publish', '--skip-existing', '--retry-timeout=0', file], { stdio: 'inherit' });
  if (run.error) throw run.error;
  process.exitCode = run.status ?? 1;
}
