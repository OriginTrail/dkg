// Pure helpers for the MCP Registry listing in /server.json. No dependencies,
// so the publish job can use them without installing anything from npm.

const EXACT_VERSION = /^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$/;

// Writes one exact release version into the listing version and every package
// version, so the listing can't advertise one release and install another.
export function renderServerJson(server, version) {
  if (!EXACT_VERSION.test(version)) {
    throw new Error(`version must be an exact release such as 10.2.3, not a tag or range: ${version}`);
  }
  const packages = server.packages ?? [];
  if (packages.length === 0) throw new Error('server.json lists no packages');
  return { ...server, version, packages: packages.map((p) => ({ ...p, version })) };
}

// Fails unless the listing version and every package version equal `version`.
export function assertVersions(server, version) {
  const found = [server.version, ...(server.packages ?? []).map((p) => p.version)];
  const stale = found.filter((v) => v !== version);
  if (stale.length) throw new Error(`expected every version field to be ${version}, found ${found.join(', ')}`);
}

// The npm package the listing installs, as `name@version`.
export function npmPackageSpec(server) {
  const npm = (server.packages ?? []).filter((p) => p.registryType === 'npm');
  if (npm.length !== 1) throw new Error(`expected exactly one npm package in server.json, found ${npm.length}`);
  return `${npm[0].identifier}@${npm[0].version}`;
}
