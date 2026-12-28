// Usage: node promotion.mjs check <server.json>
//        node promotion.mjs publish <server.json> <mcp-publisher>
// Both require the npm version the listing installs to be on "latest".
// `publish` then makes one publish attempt. publisher-check.mjs runs it
// against a stub registry on pull requests.
import { spawnSync } from 'node:child_process';
import { readReleaseTarget } from './manifest.mjs';

/**
 * Fails unless the target's version is on npm's "latest" dist-tag: the stable
 * release channel, and what `npx <package>` installs. Reads the endpoint `npm
 * dist-tag ls` uses, without the npm CLI, so it runs the same on every
 * platform. The registry is npm_config_registry, or registry.npmjs.org.
 * @param {import('./manifest.mjs').ReleaseTarget} target
 * @returns {Promise<void>}
 */
async function requireLatest(target) {
  const registry = new URL(process.env.npm_config_registry || process.env.NPM_CONFIG_REGISTRY || 'https://registry.npmjs.org/');
  if (!['http:', 'https:'].includes(registry.protocol) || registry.username || registry.password || registry.search || registry.hash) {
    throw new Error('npm registry URL must be http(s) without credentials, query or fragment');
  }
  const base = registry.href.endsWith('/') ? registry.href : `${registry.href}/`;
  // Scoped names are requested as @scope%2Fname, as npm does.
  const response = await fetch(new URL(`-/package/${target.identifier.replaceAll('/', '%2F')}/dist-tags`, base));
  if (!response.ok) throw new Error(`npm dist-tags for ${target.identifier}: HTTP ${response.status}`);
  const { latest } = /** @type {Record<string, string | undefined>} */ (await response.json());
  if (latest !== target.version) {
    throw new Error(`${target.spec} is not promoted: npm dist-tag "latest" is ${latest ?? 'unset'}. Promote it first (RELEASE_PROCESS.md section 6).`);
  }
  console.log(`${target.spec} is on npm dist-tag "latest"`);
}

const [mode, file, publisher, ...rest] = process.argv.slice(2);
if (mode === 'check' && file && !publisher) {
  await requireLatest(readReleaseTarget(file));
} else if (mode === 'publish' && file && publisher && !rest.length) {
  // If "latest" has moved, this throws and the publisher is never started.
  await requireLatest(readReleaseTarget(file));
  // --retry-timeout=0 turns off mcp-publisher's own retries (up to 4 minutes
  // by default), which would rely on the check above after "latest" may have
  // moved. To retry, run this command again.
  // --skip-existing makes a rerun succeed when this exact listing is already
  // active, for example if the first run lost the response. A listing for
  // this version with different content still fails.
  const run = spawnSync(publisher, ['publish', '--skip-existing', '--retry-timeout=0', file], { stdio: 'inherit' });
  if (run.error) throw run.error;
  process.exitCode = run.status ?? 1;
} else {
  console.error('usage: node promotion.mjs check <server.json>\n       node promotion.mjs publish <server.json> <mcp-publisher>');
  process.exitCode = 2;
}
