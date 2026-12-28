import { expect, it } from 'vitest';
import { differentBuilds, releaseLayoutFailures } from './release-layout.js';

const oldCommit = 'a'.repeat(40);
const candidateCommit = 'b'.repeat(40);
const expected = { coreCommit: candidateCommit, edgeCommit: oldCommit };

it('accepts cores on the candidate and edges on the exact prior release', () => {
  expect(releaseLayoutFailures([
    { num: 1, role: 'core', commit: candidateCommit },
    { num: 2, role: 'core', commit: candidateCommit.toUpperCase() },
    { num: 3, role: 'edge', commit: oldCommit },
  ], expected)).toEqual([]);
});

it('rejects a single-build cluster even if its version labels claim skew', () => {
  expect(releaseLayoutFailures([
    { num: 1, role: 'core', commit: candidateCommit },
    { num: 2, role: 'edge', commit: candidateCommit },
  ], expected)).toEqual([
    `node2 (edge) reports commit ${candidateCommit}; expected ${oldCommit}`,
  ]);
});

it('fails when a role or build identity is absent', () => {
  expect(releaseLayoutFailures([], expected)).toEqual(['no core node observed', 'no edge node observed']);
  expect(releaseLayoutFailures([
    { num: 1, role: 'core', commit: null },
    { num: 2, role: 'edge', commit: oldCommit },
  ], expected)).toEqual([`node1 (core) reports commit <missing>; expected ${candidateCommit}`]);
});

it('requires distinct full expected commits', () => {
  expect(releaseLayoutFailures([], { coreCommit: oldCommit, edgeCommit: oldCommit }))
    .toContain('release core and edge commits must differ');
  expect(releaseLayoutFailures([], { coreCommit: 'v10.0.18', edgeCommit: oldCommit }))
    .toContain('DKG_EXPECTED_CORE_COMMIT must be a full 40-character commit SHA');
});

it('tells two builds apart by their versions, or by two commits that are known', () => {
  const build = (version: string, commit: string | null) => ({ version, commit });
  expect(differentBuilds(build('10.2.4', null), build('10.2.5', null))).toBe(true);
  expect(differentBuilds(build('10.2.4', candidateCommit), build('10.2.4', oldCommit))).toBe(true);
  expect(differentBuilds(build('10.2.4', `${candidateCommit}-dirty`), build('10.2.4', oldCommit))).toBe(true);
});

it('does not take a commit that is missing, or written differently, for another build', () => {
  const core = { version: '10.2.4', commit: candidateCommit };
  for (const commit of [null, '', 'unknown', 'abc1234', candidateCommit, candidateCommit.toUpperCase(), `${candidateCommit}-dirty`]) {
    expect(differentBuilds(core, { version: '10.2.4', commit }), `commit ${commit}`).toBe(false);
    expect(differentBuilds({ version: '10.2.4', commit }, core), `commit ${commit}`).toBe(false);
  }
});
