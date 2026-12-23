// The npm promotion check shared by promoted.mjs and publish.mjs. Reads the
// same registry endpoint `npm dist-tag ls` uses, from the registry in
// npm_config_registry (default https://registry.npmjs.org/), without the npm
// CLI, so it runs the same on every platform.
import { assertPromoted, PROMOTED_DIST_TAG, releaseTarget } from './manifest.mjs';

/**
 * Fails unless the npm package the listing installs has been promoted: its
 * "latest" dist-tag must point at the listing's exact version.
 * @param {import('./manifest.mjs').Listing} listing
 * @returns {Promise<void>}
 */
export async function requirePromoted(listing) {
  const target = releaseTarget(listing);
  const registry = new URL(process.env.npm_config_registry || process.env.NPM_CONFIG_REGISTRY || 'https://registry.npmjs.org/');
  if (!['http:', 'https:'].includes(registry.protocol) || registry.username || registry.password || registry.search || registry.hash) {
    throw new Error('npm registry URL must be http(s) without credentials, query or fragment');
  }
  // Scoped names are requested as @scope%2Fname, as npm does.
  const url = new URL(`-/package/${target.identifier.replace('/', '%2F')}/dist-tags`, registry.href.endsWith('/') ? registry : `${registry.href}/`);
  const response = await fetch(url);
  if (!response.ok) throw new Error(`npm dist-tags for ${target.identifier}: HTTP ${response.status}`);
  assertPromoted(await response.json(), target);
  console.log(`${target.spec} is on npm dist-tag "${PROMOTED_DIST_TAG}"`);
}
