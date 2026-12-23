// Pure helpers for the MCP Registry listing in /server.json. No dependencies,
// so the publish workflow can use them without installing anything from npm.
// Types are checked JSDoc (tsconfig.typetest.json).
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

/**
 * @typedef {{ registryType: string, identifier: string, version?: string, [key: string]: unknown }} ListingPackage
 * @typedef {{ name: string, version?: string, packages?: ListingPackage[], [key: string]: unknown }} Listing
 * @typedef {{ registryType: string, identifier: string, version: string, [key: string]: unknown }} RenderedPackage
 * @typedef {{ name: string, version: string, packages: RenderedPackage[], [key: string]: unknown }} RenderedListing
 * @typedef {{ identifier: string, version: string, spec: string }} ReleaseTarget
 */

const EXACT_VERSION = /^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$/;

/** The npm dist-tag a version must have before it is listed: the stable release channel, and what `npx <package>` installs. */
export const PROMOTED_DIST_TAG = 'latest';

/**
 * Writes one exact release version into the listing version and every
 * package version, so the listing can't advertise one release and install
 * another. Throws before returning anything if the version is not exact or
 * the listing has no single npm entry.
 * @param {Listing} server
 * @param {string} version
 * @returns {RenderedListing}
 */
export function renderServerJson(server, version) {
  if (!EXACT_VERSION.test(version)) {
    throw new Error(`version must be an exact release such as 10.2.3, not a tag or range: ${version}`);
  }
  /** @type {RenderedListing} */
  const listing = { ...server, version, packages: (server.packages ?? []).map((p) => ({ ...p, version })) };
  releaseTarget(listing);
  return listing;
}

/**
 * The one npm package a listing installs, with its exact version: what the
 * promotion check reads from npm and what `npx` starts. Every release step
 * that needs the package takes it from here.
 * @param {Listing} listing
 * @returns {ReleaseTarget}
 */
export function releaseTarget(listing) {
  const npm = (listing.packages ?? []).filter((p) => p.registryType === 'npm');
  if (npm.length !== 1) throw new Error(`expected exactly one npm package in server.json, found ${npm.length}`);
  const { identifier, version } = npm[0];
  if (typeof version !== 'string' || !EXACT_VERSION.test(version)) {
    throw new Error(`the npm entry for ${identifier} has no exact version: render the listing first`);
  }
  return { identifier, version, spec: `${identifier}@${version}` };
}

/**
 * Read-only check that `listing` is exactly what renderServerJson produces
 * for `version`, so the rule for which fields carry the release lives only
 * in renderServerJson. Returns the release target.
 * @param {Listing} listing
 * @param {string} version
 * @returns {ReleaseTarget}
 */
export function assertRenderedFor(listing, version) {
  const expected = renderServerJson(listing, version);
  if (!isDeepStrictEqual(listing, expected)) {
    throw new Error(`listing is not rendered for ${version}: found version ${listing.version} and package versions ${(listing.packages ?? []).map((p) => p.version).join(', ')}`);
  }
  return releaseTarget(expected);
}

/**
 * Fails unless `bytes` hash to `expectedSha256` (hex), so a job uses exactly
 * the listing file that was validated.
 * @param {Uint8Array} bytes
 * @param {string} expectedSha256
 */
export function assertSha256(bytes, expectedSha256) {
  const actual = createHash('sha256').update(bytes).digest('hex');
  if (actual !== expectedSha256.trim().toLowerCase()) {
    throw new Error(`listing SHA-256 is ${actual}, expected ${expectedSha256}: this is not the validated listing`);
  }
}

/**
 * Fails unless the npm dist-tag PROMOTED_DIST_TAG points at the target's version.
 * @param {Record<string, string> | undefined} distTags
 * @param {ReleaseTarget} target
 */
export function assertPromoted(distTags, target) {
  const current = distTags?.[PROMOTED_DIST_TAG];
  if (current !== target.version) {
    throw new Error(`${target.spec} is not promoted: npm dist-tag "${PROMOTED_DIST_TAG}" is ${current ?? 'unset'}. Promote it first (RELEASE_PROCESS.md section 6).`);
  }
}
