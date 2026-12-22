// Pure helpers for the MCP Registry listing in /server.json. No dependencies,
// so the publish workflow can use them without installing anything from npm.

const EXACT_VERSION = /^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$/;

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
