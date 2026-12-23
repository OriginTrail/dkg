// The promotion check and the publish operation, shared by promotion.mjs (the
// release command) and publisher-check.mjs (its pull-request check).
import { readReleaseTarget } from './manifest.mjs';

/**
 * Fails unless the target's version is on npm's "latest" dist-tag: the stable
 * release channel, and what `npx <package>` installs. Reads the endpoint `npm
 * dist-tag ls` uses, without the npm CLI, so it runs the same on every
 * platform.
 * @param {import('./manifest.mjs').ReleaseTarget} target
 * @param {string} [registryUrl] Default: npm_config_registry, then registry.npmjs.org.
 * @returns {Promise<void>}
 */
export async function requireLatest(target, registryUrl) {
  const registry = new URL(registryUrl || process.env.npm_config_registry || process.env.NPM_CONFIG_REGISTRY || 'https://registry.npmjs.org/');
  if (!['http:', 'https:'].includes(registry.protocol) || registry.username || registry.password || registry.search || registry.hash) {
    throw new Error('npm registry URL must be http(s) without credentials, query or fragment');
  }
  const base = registry.href.endsWith('/') ? registry.href : `${registry.href}/`;
  // Scoped names are requested as @scope%2Fname, as npm does.
  const response = await fetch(new URL(`-/package/${target.identifier.replace('/', '%2F')}/dist-tags`, base));
  if (!response.ok) throw new Error(`npm dist-tags for ${target.identifier}: HTTP ${response.status}`);
  const { latest } = /** @type {Record<string, string | undefined>} */ (await response.json());
  if (latest !== target.version) {
    throw new Error(`${target.spec} is not promoted: npm dist-tag "latest" is ${latest ?? 'unset'}. Promote it first (RELEASE_PROCESS.md section 6).`);
  }
  console.log(`${target.spec} is on npm dist-tag "latest"`);
}

/**
 * Checks npm "latest", then runs the publisher once. If "latest" has moved,
 * the publisher is never started.
 *
 * --retry-timeout=0 turns off mcp-publisher's own retries (up to 4 minutes by
 * default), which would rely on this check after "latest" may have moved. To
 * retry, call this again.
 * --skip-existing makes a rerun succeed when this exact listing is already
 * active, for example if the first run lost the response. A listing for this
 * version with different content still fails.
 * @template T
 * @param {string} file The rendered listing.
 * @param {(args: string[]) => T | Promise<T>} runPublisher Runs mcp-publisher with these arguments.
 * @param {string} [registryUrl]
 * @returns {Promise<T>}
 */
export async function publishListing(file, runPublisher, registryUrl) {
  await requireLatest(readReleaseTarget(file), registryUrl);
  return runPublisher(['publish', '--skip-existing', '--retry-timeout=0', file]);
}
