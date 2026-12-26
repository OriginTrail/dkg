// SPDX-License-Identifier: Apache-2.0
// These uncoded replies belong to the old daemon. Current wording may change.
const historicalGraphMissing = 'No catch-up job found';
const historicalPinnedMissing = id => 'Catch-up job "' + id + '" not found';
const legacyReleases = new Map([
  ['10.2.0', '993908eea3013942ae36a08fafefd59a35af161d'],
  ['10.2.1', 'f36eba97989b55219a60ed1b510e6c324b56aa7b'],
  ['10.2.2', '53646b80c47a1041b10b8b773c196bc48146b62e'],
]);
const noAgent = 'This node has no agent authorized to read this project. Ask the curator to invite an agent first.';
const notInvited = /^Your agent \(0x[0-9a-fA-F]{40}\) is not authorized to read this project\. Ask the curator to invite you first\.$/;

// Mixed-version devnets may opt into additional builds whose old refusal
// contract was checked independently. Only accept a full version/commit pair.
export function verifiedLegacyBuilds(input = '') {
  const releases = new Map(legacyReleases);
  if (!input) return releases;
  for (const pin of input.split(',')) {
    const match = /^(\d+\.\d+\.\d+)@([0-9a-f]{40})$/.exec(pin);
    if (!match || (releases.has(match[1]) && releases.get(match[1]) !== match[2])) {
      throw new Error('Invalid or conflicting DEVNET_LEGACY_DENIAL_BUILDS entry');
    }
    releases.set(match[1], match[2]);
  }
  return releases;
}

export async function legacyDenial(data, status, releases = legacyReleases) {
  if (Object.keys(data).length !== 1 || typeof data.error !== 'string'
    || (data.error !== noAgent && !notInvited.test(data.error))) return false;
  const build = await status();
  // A devnet built from a release tag has a monorepo stamp. An unstamped
  // checkout can expose a SHA too, but has no compiler build time.
  return !!build && releases.has(build.version) && build.commit === releases.get(build.version)
    && build.commitShort === build.commit.slice(0, 8)
    && typeof build.buildTime === 'string' && Number.isFinite(Date.parse(build.buildTime))
    && typeof build.distTag === 'string' && !!build.distTag.trim()
    && build.distTag !== 'unknown';
}

export function legacyMissing(data, job) {
  const message = job ? historicalPinnedMissing(job) : historicalGraphMissing;
  return Object.keys(data).length === 1 && data.error === message;
}
