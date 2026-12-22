// SPDX-License-Identifier: Apache-2.0
// These uncoded replies belong to the old daemon. Current wording may change.
const historicalGraphMissing = 'No catch-up job found';
const historicalPinnedMissing = id => 'Catch-up job "' + id + '" not found';
const legacyReleases = new Map([
  ['10.2.1', 'f36eba97989b55219a60ed1b510e6c324b56aa7b'],
  ['10.2.2', '53646b80c47a1041b10b8b773c196bc48146b62e'],
]);
const noAgent = 'This node has no agent authorized to read this project. Ask the curator to invite an agent first.';
const notInvited = /^Your agent \(0x[0-9a-fA-F]{40}\) is not authorized to read this project\. Ask the curator to invite you first\.$/;

export async function legacyDenial(data, status) {
  if (Object.keys(data).length !== 1 || typeof data.error !== 'string'
    || (data.error !== noAgent && !notInvited.test(data.error))) return false;
  const build = await status();
  return !!build && legacyReleases.has(build.version) && build.commit === legacyReleases.get(build.version);
}

export function legacyMissing(data, job) {
  const message = job ? historicalPinnedMissing(job) : historicalGraphMissing;
  return Object.keys(data).length === 1 && data.error === message;
}
