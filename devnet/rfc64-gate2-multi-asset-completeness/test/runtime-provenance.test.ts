import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { test } from 'node:test';

import {
  assertGate2ExecutedRuntimeMatchesBuildV1,
  buildGate2ExecutedRuntimeManifestV1,
  buildGate2RuntimeManifestFromEntriesV1,
  buildGate2RuntimeProvenanceV1,
  GATE2_RUNTIME_PACKAGE_CLOSURE,
} from '../runtime-provenance.ts';
import { resolveGate2HarnessDataDirV1 } from '../two-agent-harness.ts';

const SOURCE_COMMIT = 'b'.repeat(40);
const FILES = [
  { path: 'packages/cli/dist/cli.js', byteLength: 5, sha256: `0x${'5'.repeat(64)}` },
  { path: 'packages/agent/dist/index.js', byteLength: 1, sha256: `0x${'1'.repeat(64)}` },
  { path: 'packages/chain/dist/index.js', byteLength: 2, sha256: `0x${'2'.repeat(64)}` },
  { path: 'packages/core/dist/index.js', byteLength: 3, sha256: `0x${'3'.repeat(64)}` },
  { path: 'packages/storage/dist/index.js', byteLength: 4, sha256: `0x${'4'.repeat(64)}` },
] as const;
const IDENTITIES = {
  author: { hostIdentity: 'host-a', pid: 101 },
  receiverBeforeCrash: { hostIdentity: 'host-b', pid: 101 },
  receiverAfterRestart: { hostIdentity: 'host-c', pid: 101 },
} as const;

test('runtime manifests are deterministic and bind exact loaded bytes', () => {
  const build = buildGate2RuntimeManifestFromEntriesV1(SOURCE_COMMIT, FILES);
  const reordered = buildGate2RuntimeManifestFromEntriesV1(SOURCE_COMMIT, [...FILES].reverse());
  assert.deepEqual(build, reordered);
  const loaded = buildGate2ExecutedRuntimeManifestV1(SOURCE_COMMIT, FILES);
  assert.doesNotThrow(() => assertGate2ExecutedRuntimeMatchesBuildV1(loaded, build));

  const changed = buildGate2ExecutedRuntimeManifestV1(SOURCE_COMMIT, [
    { ...FILES[0], sha256: `0x${'f'.repeat(64)}` },
    ...FILES.slice(1),
  ]);
  assert.throws(
    () => assertGate2ExecutedRuntimeMatchesBuildV1(changed, build),
    /outside the clean-build snapshot/u,
  );
});

test('release CLI profile binds the clean build, loaded entrypoint, and process identities', () => {
  const build = buildGate2RuntimeManifestFromEntriesV1(SOURCE_COMMIT, FILES);
  const loaded = buildGate2ExecutedRuntimeManifestV1(SOURCE_COMMIT, FILES);
  const provenance = buildGate2RuntimeProvenanceV1(build, [
    { id: 'author', identity: IDENTITIES.author, loaded },
    { id: 'receiverBeforeCrash', identity: IDENTITIES.receiverBeforeCrash, loaded },
    { id: 'receiverAfterRestart', identity: IDENTITIES.receiverAfterRestart, loaded },
  ]);

  assert.equal(build.schemaVersion, 'dkg-rfc64-release-cli-runtime-manifest-v1');
  assert.equal(
    build.manifestDigest,
    '0x0661ed1bddccfc103fd93239f05d13c34fef68402f0c5f7c3c038469944761c3',
  );
  assert.deepEqual(build.build, {
    buildArgs: [
      '-r',
      '--filter',
      '@origintrail-official/dkg...',
      '--filter',
      '!@origintrail-official/dkg-evm-module',
      'run',
      'build',
    ],
    cleanArgs: [
      '-r',
      '--filter',
      '@origintrail-official/dkg...',
      '--filter',
      '!@origintrail-official/dkg-evm-module',
      'run',
      'clean',
    ],
    command: 'pnpm',
  });
  assert.deepEqual(build.packageClosure, GATE2_RUNTIME_PACKAGE_CLOSURE);
  assert.equal(loaded.schemaVersion, 'dkg-rfc64-release-cli-executed-runtime-manifest-v1');
  assert.equal(loaded.entrypoint, 'packages/cli/dist/cli.js');
  assert.equal(
    loaded.manifestDigest,
    '0x2e7894a9672bf040b1bba32806484f7c0b09c998859dcc2a161c83025b90e1b7',
  );
  assert.equal(provenance.schemaVersion, 'dkg-rfc64-gate2-runtime-provenance-v2');
  assert.equal(
    provenance.provenanceDigest,
    '0xc2da50145a475c4d9adb9b24845419cce9d29d6e2cf2a0f239ea9295c4c5372b',
  );
});

test('runtime provenance rejects missing entrypoints and process substitution', () => {
  const build = buildGate2RuntimeManifestFromEntriesV1(SOURCE_COMMIT, FILES);
  const complete = buildGate2ExecutedRuntimeManifestV1(SOURCE_COMMIT, FILES);
  const { entrypoint: _entrypoint, ...withoutEntrypoint } = complete;
  const incomplete = withoutEntrypoint as typeof complete;
  assert.throws(
    () => assertGate2ExecutedRuntimeMatchesBuildV1(incomplete, build),
    /internally canonical|mandatory runtime entrypoint/u,
  );
  const loaded = buildGate2ExecutedRuntimeManifestV1(SOURCE_COMMIT, FILES);
  assert.throws(
    () => buildGate2RuntimeProvenanceV1(build, [
      { id: 'receiverBeforeCrash', identity: IDENTITIES.receiverBeforeCrash, loaded },
      { id: 'author', identity: IDENTITIES.author, loaded },
      { id: 'receiverAfterRestart', identity: IDENTITIES.receiverAfterRestart, loaded },
    ]),
    /process 0 must be author/u,
  );
});

test('process identity permits equal PIDs on different hosts and rejects same-host reuse', () => {
  const build = buildGate2RuntimeManifestFromEntriesV1(SOURCE_COMMIT, FILES);
  const loaded = buildGate2ExecutedRuntimeManifestV1(SOURCE_COMMIT, FILES);
  assert.doesNotThrow(() => buildGate2RuntimeProvenanceV1(build, [
    { id: 'author', identity: { hostIdentity: 'host-a', pid: 201 }, loaded },
    { id: 'receiverBeforeCrash', identity: { hostIdentity: 'host-b', pid: 201 }, loaded },
    { id: 'receiverAfterRestart', identity: { hostIdentity: 'host-c', pid: 202 }, loaded },
  ]));
  assert.throws(
    () => buildGate2RuntimeProvenanceV1(build, [
      { id: 'author', identity: { hostIdentity: 'host-a', pid: 201 }, loaded },
      { id: 'receiverBeforeCrash', identity: { hostIdentity: 'host-a', pid: 201 }, loaded },
      { id: 'receiverAfterRestart', identity: { hostIdentity: 'host-c', pid: 202 }, loaded },
    ]),
    /duplicate process identity/u,
  );
});

test('relative data directories use the daemon launch cwd', () => {
  assert.equal(
    resolveGate2HarnessDataDirV1('/srv/dkg/release', 'state/receiver'),
    '/srv/dkg/release/state/receiver',
  );
  assert.equal(
    resolveGate2HarnessDataDirV1('/srv/dkg/release', '/var/lib/dkg/receiver'),
    '/var/lib/dkg/receiver',
  );
});

test('direct run.ts execution fails closed without the clean-build launch receipt', () => {
  const repoRoot = resolve(import.meta.dirname, '../../..');
  const runPath = resolve(import.meta.dirname, '../run.ts');
  const result = spawnSync(process.execPath, ['--import', 'tsx', runPath], {
    cwd: repoRoot,
    encoding: 'utf8',
    env: process.env,
    timeout: 30_000,
  });
  assert.notEqual(result.status, 0);
  assert.match(
    `${result.stdout}${result.stderr}`,
    /requires its clean-build launcher; direct run\.ts execution is forbidden/u,
  );
});

test('public launcher calls execute and publishes the VM result to a fresh path', (t) => {
  // Exercise the actual entrypoints and evidence writer in isolation. The
  // expensive clean build and two-agent result are fixtures, not live proof.
  const root = mkdtempSync(resolve(tmpdir(), 'gate2-handoff-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const gate = resolve(root, 'devnet/gate');
  const lifecycle = resolve(gate, '../rfc64-persistence-lifecycle');
  mkdirSync(resolve(gate, 'src'), { recursive: true });
  mkdirSync(lifecycle);
  writeFileSync(resolve(root, 'package.json'), '{"type":"module"}');
  for (const path of [
    'launch-public-vm.ts', 'public-vm.ts', 'src/canonical.ts', '../rfc64-runtime-canonical.mts',
    '../rfc64-persistence-lifecycle/process-lifecycle.ts',
  ]) copyFileSync(resolve(import.meta.dirname, '..', path), resolve(gate, path));
  copyFileSync(resolve(import.meta.dirname, '../../rfc64-persistence-lifecycle/evidence.ts'),
    resolve(lifecycle, 'writer.ts'));
  writeFileSync(resolve(lifecycle, 'evidence.ts'), `
    export { atomicWriteExactBytes } from './writer.ts';
    export const readCleanRepositoryHead = () => 'b'.repeat(40);
  `);
  writeFileSync(resolve(gate, 'runtime-provenance.ts'), `
    let receipt;
    export const runGate2CleanRuntimeBuildV1 = () => {};
    export const buildGate2RuntimeManifestV1 = () => ({ manifestDigest: 'manifest' });
    export const installGate2RuntimeLaunchReceiptV1 = value => { receipt = value; };
    export const consumeGate2RuntimeLaunchReceiptV1 = () => receipt;
  `);
  writeFileSync(resolve(gate, 'two-agent-harness.ts'), `
    export const assertGate2HarnessSourceStateV1 = (_, head) => head;
    export const createGate2TwoAgentDataDirsV1 = () => ({
      author: import.meta.dirname + '/author', receiver: import.meta.dirname + '/receiver'
    });
  `);
  writeFileSync(resolve(gate, 'single-asset-vm.ts'), `
    export async function runSingleVm(_, dirs, head, manifest, mode) {
      if (mode !== 'public') throw Error('public mode required');
      return {
        authorReady: { processId: 1, peerId: 'a' }, receiverReady: { processId: 2, peerId: 'b' },
        numericId: '17', policyDigest: 'policy', successorDigest: 'head',
        applied: { appliedInventoryDigest: 'inventory', inventoryRowCount: '1', currentCatalogHeadDigest: 'head' },
        vmGraph: 'urn:public:17', vm: { tripleCount: 1, projectionNQuads: 'projection' }, metadata: []
      };
    }
  `);
  const artifact = resolve(root, 'handoff.json');
  const result = spawnSync(process.execPath, ['--import', 'tsx', resolve(gate, 'launch-public-vm.ts')], {
    env: { ...process.env, DKG_RFC64_M2_PUBLIC_VM_ARTIFACT: artifact }, encoding: 'utf8', timeout: 30_000,
  });
  assert.equal(result.status, 0, result.stderr);
  const proof = JSON.parse(readFileSync(artifact, 'utf8'));
  assert.equal(proof.chain.numericContextGraphId, '17');
  assert.equal(proof.catalog.headDigest, 'head');
  assert.equal(proof.verifiableMemory.graph, 'urn:public:17');
  assert.equal(proof.verifiableMemory.exactProjection, 'projection');
});
