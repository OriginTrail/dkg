// Pure helpers for the MCP Registry listing in /server.json. No dependencies,
// so the publish workflow can use them without installing anything from npm.
// Types: manifest.d.mts.
import { isDeepStrictEqual } from 'node:util';

const EXACT_VERSION = /^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$/;

// The npm dist-tag a version must have before it is listed: the stable
// release channel, and what `npx <package>` installs.
export const PROMOTED_DIST_TAG = 'latest';

// The npm package the listing installs, as `name@version`. Fails unless the
// listing has exactly one npm package.
export function npmPackageSpec(server) {
  const npm = (server.packages ?? []).filter((p) => p.registryType === 'npm');
  if (npm.length !== 1) throw new Error(`expected exactly one npm package in server.json, found ${npm.length}`);
  return `${npm[0].identifier}@${npm[0].version}`;
}

// Writes one exact release version into the listing version and every
// package version, so the listing can't advertise one release and install
// another, and resolves the npm package it installs. Throws before returning
// anything if the version or the npm entry is invalid.
export function renderServerJson(server, version) {
  if (!EXACT_VERSION.test(version)) {
    throw new Error(`version must be an exact release such as 10.2.3, not a tag or range: ${version}`);
  }
  const listing = { ...server, version, packages: (server.packages ?? []).map((p) => ({ ...p, version })) };
  return { listing, npmSpec: npmPackageSpec(listing) };
}

// Read-only check that `listing` is exactly what renderServerJson produces
// for `version`, so the rule for which fields carry the release lives only in
// renderServerJson. Returns the npm spec.
export function assertRenderedFor(listing, version) {
  const { listing: expected, npmSpec } = renderServerJson(listing, version);
  if (!isDeepStrictEqual(listing, expected)) {
    throw new Error(`listing is not rendered for ${version}: found version ${listing.version} and package versions ${(listing.packages ?? []).map((p) => p.version).join(', ')}`);
  }
  return npmSpec;
}

// Fails unless the npm dist-tag PROMOTED_DIST_TAG points at `version`.
export function assertPromoted(distTags, packageName, version) {
  const current = distTags?.[PROMOTED_DIST_TAG];
  if (current !== version) {
    throw new Error(`${packageName}@${version} is not promoted: npm dist-tag "${PROMOTED_DIST_TAG}" is ${current ?? 'unset'}. Promote it first (RELEASE_PROCESS.md section 6).`);
  }
}
