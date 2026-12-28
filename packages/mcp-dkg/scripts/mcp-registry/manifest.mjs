// Helpers for the MCP Registry listing in /server.json. No dependencies,
// so the publish workflow can use them without installing anything from npm.
// Types are checked JSDoc (tsconfig.typetest.json).
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

/**
 * @typedef {object} LaunchFields The fields that decide how clients start a package.
 * @property {{ type: string, [key: string]: unknown }} [transport]
 * @property {string} [runtimeHint]
 * @property {unknown[]} [runtimeArguments]
 * @property {unknown[]} [packageArguments]
 * @property {{ name: string, value?: unknown, default?: unknown, [key: string]: unknown }[]} [environmentVariables]
 *
 * @typedef {{ registryType: string, identifier: string, version?: string, [key: string]: unknown } & LaunchFields} ListingPackage
 * @typedef {{ name: string, version?: string, packages?: ListingPackage[], remotes?: unknown[], [key: string]: unknown }} Listing
 * @typedef {ListingPackage & { version: string }} RenderedPackage
 * @typedef {{ name: string, version: string, packages: [RenderedPackage], [key: string]: unknown }} RenderedListing
 * @typedef {{ identifier: string, version: string, spec: string }} ReleaseTarget
 */

const EXACT_VERSION = /^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$/;
// npm's rule for new package names, so an identifier can't be read as an
// option, a path or another kind of npm spec.
const NPM_NAME = /^(?:@[a-z0-9~][a-z0-9._~-]*\/)?[a-z0-9~][a-z0-9._~-]*$/;

/**
 * Writes one exact release version into the listing and its npm entry, so the listing can't advertise one release and install
 * another. Throws before returning anything if the version is not exact, the
 * listing has no single npm entry, or the start-up check can't cover it.
 * @param {Listing} server
 * @param {string} version
 * @returns {{ listing: RenderedListing, target: ReleaseTarget }}
 */
export function renderServerJson(server, version) {
  if (!EXACT_VERSION.test(version)) {
    throw new Error(`version must be an exact release such as 10.2.3, not a tag or range: ${version}`);
  }
  const npm = { ...supportedPackage(server), version };
  return { listing: { ...server, version, packages: [npm] }, target: targetOf(npm) };
}

/**
 * Reads a rendered listing file and returns the npm package it installs.
 * @param {string} file
 * @returns {ReleaseTarget}
 */
export function readReleaseTarget(file) {
  return releaseTarget(JSON.parse(readFileSync(file, 'utf8')));
}

/**
 * @param {Listing} listing
 * @returns {ListingPackage}
 */
function npmPackage(listing) {
  const npm = (listing.packages ?? []).filter((p) => p.registryType === 'npm');
  if (npm.length !== 1) throw new Error(`expected exactly one npm package in server.json, found ${npm.length}`);
  return npm[0];
}

/**
 * @param {ListingPackage} npm
 * @returns {ReleaseTarget}
 */
function targetOf({ identifier, version }) {
  if (typeof identifier !== 'string' || !NPM_NAME.test(identifier)) throw new Error(`not an npm package name: ${JSON.stringify(identifier)}`);
  if (typeof version !== 'string' || !EXACT_VERSION.test(version)) {
    throw new Error(`the npm entry for ${identifier} has no exact version: render the listing first`);
  }
  return { identifier, version, spec: `${identifier}@${version}` };
}

/**
 * The one npm package a listing installs, with its exact version: what the
 * promotion check reads from npm.
 * @param {Listing} listing
 * @returns {ReleaseTarget}
 */
export function releaseTarget(listing) {
  return targetOf(npmPackage(listing));
}

/**
 * The npm entry of a listing that the start-up check covers. smoke.mjs runs
 * `npx --yes <spec>` over stdio, so a listing that offers anything else, or
 * would start any other way, is refused: it would be published untested.
 * Settings that only describe what a user can configure are fine.
 * @param {Listing} listing
 * @returns {ListingPackage}
 */
function supportedPackage(listing) {
  const npm = npmPackage(listing);
  // Clients can pick any package or remote endpoint a listing offers.
  if (listing.packages?.length !== 1 || listing.remotes?.length) {
    throw new Error(`the listing offers more than ${npm.identifier}, which the start-up check does not cover`);
  }
  const { transport, runtimeHint, runtimeArguments = [], packageArguments = [], environmentVariables = [] } = npm;
  /** @param {string} what */
  const refuse = (what) => new Error(`the npm entry for ${npm.identifier} sets ${what}, which the start-up check does not cover`);
  if (transport?.type !== 'stdio') throw refuse(`transport ${transport?.type ?? '(none)'}`);
  if (runtimeHint !== undefined && runtimeHint !== 'npx') throw refuse(`runtimeHint ${runtimeHint}`);
  if (runtimeArguments.length) throw refuse('runtimeArguments');
  if (packageArguments.length) throw refuse('packageArguments');
  const fixed = environmentVariables.find((v) => v.value !== undefined || v.default !== undefined);
  if (fixed) throw refuse(`environmentVariables ${fixed.name} to a value`);
  return npm;
}

/**
 * The release target of a rendered listing that the start-up check covers.
 * @param {Listing} listing
 * @returns {ReleaseTarget}
 */
export function smokeTarget(listing) {
  return targetOf(supportedPackage(listing));
}

/**
 * Read-only check that the listing version and every package version are
 * `version`. Returns the release target.
 * @param {Listing} listing
 * @param {string} version
 * @returns {ReleaseTarget}
 */
export function assertRenderedFor(listing, version) {
  const packageVersions = (listing.packages ?? []).map((p) => p.version);
  if (listing.version !== version || packageVersions.some((v) => v !== version)) {
    throw new Error(`listing is not rendered for ${version}: found version ${listing.version} and package versions ${packageVersions.join(', ')}`);
  }
  return releaseTarget(listing);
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
