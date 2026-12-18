import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { test } from 'node:test';

import {
  assertGate2ExecutedRuntimeMatchesBuildV1,
  prepareGate2RuntimeLaunchReceiptV1,
  buildGate2ExecutedRuntimeManifestV1,
  buildGate2RuntimeManifestFromEntriesV1,
  buildGate2RuntimeProvenanceV1,
  GATE2_RUNTIME_PACKAGE_CLOSURE,
} from '../runtime-provenance.ts';
import { launchPublicVm } from '../gate2-launcher.ts';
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

test('direct public-vm.ts execution rejects without touching an existing artifact', t => {
  const dir = mkdtempSync(resolve(tmpdir(), 'gate2-direct-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const artifact = resolve(dir, 'prior.json');
  writeFileSync(artifact, 'prior evidence');
  const result = spawnSync(process.execPath, ['--import', 'tsx', resolve(import.meta.dirname, '../public-vm.ts')], {
    cwd: resolve(import.meta.dirname, '../../..'), encoding: 'utf8', timeout: 30_000,
    env: { ...process.env, DKG_RFC64_M2_PUBLIC_VM_ARTIFACT: artifact },
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /use launch-public-vm\.ts/u);
  assert.equal(readFileSync(artifact, 'utf8'), 'prior evidence');
});

test('public launcher consumes the runtime receipt and publishes the scenario result', async (t) => {
  const root = mkdtempSync(resolve(tmpdir(), 'gate2-handoff-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const artifact = resolve(root, 'handoff.json');
  const manifest = buildGate2RuntimeManifestFromEntriesV1(SOURCE_COMMIT, FILES);
  const previous = process.env.DKG_RFC64_M2_PUBLIC_VM_ARTIFACT;
  t.after(() => {
    if (previous === undefined) delete process.env.DKG_RFC64_M2_PUBLIC_VM_ARTIFACT;
    else process.env.DKG_RFC64_M2_PUBLIC_VM_ARTIFACT = previous;
  });
  process.env.DKG_RFC64_M2_PUBLIC_VM_ARTIFACT = artifact;
  const build = t.mock.fn();
  let observed = SOURCE_COMMIT;
  const launch = (drift: boolean) => launchPublicVm({
    readHead: () => SOURCE_COMMIT, build, manifest: () => manifest,
  }, {
    assertSource: (_, head, receipt) => {
      if (observed !== head) throw new Error('source changed during scenario');
      assert.equal(receipt, manifest);
      assert.equal(head, SOURCE_COMMIT);
      return head;
    },
    run: async (_, dirs, head, receipt, mode) => {
      assert.equal(mode, 'public');
      assert.equal(receipt, manifest);
      assert.equal(head, SOURCE_COMMIT);
      assert.notEqual(dirs.author, dirs.receiver);
      if (drift) observed = 'f'.repeat(40);
      return {
        authorReady: { processId: 1, peerId: 'a' }, receiverReady: { processId: 2, peerId: 'b' },
        numericId: '17', policyDigest: 'policy', successorDigest: 'head',
        applied: { appliedInventoryDigest: 'inventory', inventoryRowCount: '1', currentCatalogHeadDigest: 'head' },
        vmGraph: 'urn:public:17', vm: { tripleCount: 1, projectionNQuads: 'projection' }, metadata: [],
      };
    },
  });
  await launch(false);
  assert.equal(build.mock.callCount(), 1);
  const proof = JSON.parse(readFileSync(artifact, 'utf8'));
  assert.equal(proof.runtimeBuildManifestDigest, manifest.manifestDigest);
  assert.equal(proof.chain.numericContextGraphId, '17');
  assert.equal(proof.catalog.headDigest, 'head');
  assert.equal(proof.verifiableMemory.graph, 'urn:public:17');
  assert.equal(proof.verifiableMemory.exactProjection, 'projection');
  writeFileSync(artifact, 'prior evidence');
  await assert.rejects(launch(true), /source changed during scenario/u);
  assert.equal(readFileSync(artifact, 'utf8'), 'prior evidence');
});

test('both Gate 2 launch paths stop before manifest or scenario loading on HEAD drift', async () => {
  function runtime() {
    let head = SOURCE_COMMIT;
    return {
      readHead: () => head,
      build: () => { head = 'c'.repeat(40); },
      manifest: () => assert.fail('must not create a receipt'),
    };
  }
  assert.throws(() => prepareGate2RuntimeLaunchReceiptV1('.', runtime()), /HEAD changed/);
  await assert.rejects(launchPublicVm(runtime()), /HEAD changed/);
});

test('fresh Gate 2 entrypoints reject drift before loading either scenario', t => {
  const root = mkdtempSync(resolve(tmpdir(), 'gate2-drift-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const source = resolve(import.meta.dirname, '..');
  writeFileSync(resolve(root, 'package.json'), JSON.stringify({ type: 'module' }));
  // Use the real entrypoints and provenance check in a fresh module cache.
  // Only substitute the build dependencies and make scenario imports observable.
  for (const file of ['launch-live.ts', 'launch-public-vm.ts', 'gate2-launcher.ts']) {
    copyFileSync(resolve(source, file), resolve(root, file));
  }
  const runtime = pathToFileURL(resolve(source, 'runtime-provenance.ts')).href;
  writeFileSync(resolve(root, 'runtime-provenance.ts'), `
    import { prepareGate2RuntimeLaunchReceiptV1 as prepare } from ${JSON.stringify(runtime)};
    export function installGate2RuntimeLaunchReceiptV1() { throw new Error('early install'); }
    export function prepareGate2RuntimeLaunchReceiptV1(root) {
      let head = 'a'.repeat(40);
      return prepare(root, {
        readHead: () => head, build: () => { head = 'b'.repeat(40); },
        manifest: () => { console.error('manifest created'); throw new Error('early manifest'); },
      });
    }
  `);
  for (const file of ['run.ts', 'public-vm.ts']) {
    writeFileSync(resolve(root, file), "console.error('scenario loaded'); export function execute() {}");
  }
  for (const launch of ['launch-live.ts', 'launch-public-vm.ts']) {
    const result = spawnSync(process.execPath, ['--import', 'tsx', resolve(root, launch)], {
      cwd: source, encoding: 'utf8', timeout: 30_000,
    });
    const output = result.stdout + result.stderr;
    assert.equal(result.status, 1, output);
    assert.match(output, /HEAD changed during the clean runtime build/u);
    assert.doesNotMatch(output, /scenario loaded|manifest created/u);
  }

  writeFileSync(resolve(root, 'runtime-provenance.ts'),
    "export function prepareGate2RuntimeLaunchReceiptV1() { return { sourceCommit: 'prepared' }; }");
  for (const [launch, file] of [['launch-live.ts', 'run.ts'], ['launch-public-vm.ts', 'public-vm.ts']] as const) {
    writeFileSync(resolve(root, file),
      `export function execute(receipt) { console.log('${file}', receipt.sourceCommit); }`);
    const result = spawnSync(process.execPath, ['--import', 'tsx', resolve(root, launch)], {
      cwd: source, encoding: 'utf8', timeout: 30_000,
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), `${file} prepared`);
  }
});
