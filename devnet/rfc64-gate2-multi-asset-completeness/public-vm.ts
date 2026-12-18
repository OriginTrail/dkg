import { rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import process from 'node:process';

import { runSingleVm, ON_CHAIN_CONTEXT_GRAPH_ID, POLICY } from './single-asset-vm.ts';
import {
  atomicWriteExactBytes,
} from '../rfc64-persistence-lifecycle/evidence.js';
import {
  ChildProcessRegistry,
  cleanupPreservingPrimaryFailure,
} from '../rfc64-persistence-lifecycle/process-lifecycle.js';
import { canonicalDocument, type CanonicalValue } from './src/canonical.ts';
import {
  consumeGate2RuntimeLaunchReceiptV1,
} from './runtime-provenance.ts';
import {
  assertGate2HarnessSourceStateV1,
  createGate2TwoAgentDataDirsV1,
} from './two-agent-harness.ts';

const REPO_ROOT = resolve(import.meta.dirname, '../..');
const DEFAULT_ARTIFACT = join(import.meta.dirname, 'artifacts/m2-public-vm-result.json');

export async function execute(): Promise<void> {
  const launchReceipt = consumeGate2RuntimeLaunchReceiptV1();
  const headBefore = assertGate2HarnessSourceStateV1(
    REPO_ROOT,
    launchReceipt.sourceCommit,
    launchReceipt.manifest,
  );
  const dataDirs = createGate2TwoAgentDataDirsV1('m2-public-vm');
  const children = new ChildProcessRegistry(20_000);
  let operationFailed = true;
  let primaryFailure: unknown;
  try {
    const { authorReady, receiverReady, numericId, successorDigest, applied, vmGraph, vm, metadata, policyDigest } =
      await runSingleVm(children, dataDirs, headBefore, launchReceipt.manifest, {
        numericId: ON_CHAIN_CONTEXT_GRAPH_ID,
        snapshot: { policy: POLICY, policyDigest: `0x${'cd'.repeat(32)}`, roster: null },
      });
    const headAfter = assertGate2HarnessSourceStateV1(
      REPO_ROOT,
      headBefore,
      launchReceipt.manifest,
    );

    const artifact = Object.freeze({
      gate: 'OT-RFC-64 M2 public finalized VM separate-process proof',
      status: 'PASS',
      repository: { testedHeadCommit: headAfter, cleanBeforeAndAfter: true },
      processes: {
        harnessPid: process.pid,
        authorPid: authorReady.processId,
        receiverPid: receiverReady.processId,
        authorPeerId: authorReady.peerId,
        receiverPeerId: receiverReady.peerId,
      },
      policy: { digest: policyDigest, source: 'finalized-chain' },
      chain: {
        numericContextGraphId: numericId.output,
        finalizedBlockNumber: '123',
        finalizedBlockHash: `0x${'77'.repeat(32)}`,
      },
      catalog: {
        headDigest: successorDigest,
        appliedInventoryDigest: applied.appliedInventoryDigest,
        inventoryRowCount: applied.inventoryRowCount,
      },
      verifiableMemory: {
        graph: vmGraph,
        tripleCount: vm.tripleCount,
        exactProjection: vm.projectionNQuads,
        metadataBindings: metadata,
      },
      runtimeBuildManifestDigest: launchReceipt.manifest.manifestDigest,
    });
    const artifactPath = process.env.DKG_RFC64_M2_PUBLIC_VM_ARTIFACT ?? DEFAULT_ARTIFACT;
    const publication = atomicWriteExactBytes(
      artifactPath,
      new TextEncoder().encode(canonicalDocument(artifact as unknown as CanonicalValue)),
    );
    process.stdout.write(
      `[rfc64-m2-public-vm] PASS artifact=${artifactPath} sha256=${publication.sha256}\n`,
    );
    operationFailed = false;
  } catch (error) {
    primaryFailure = error;
  } finally {
    await cleanupPreservingPrimaryFailure({
      operationFailed,
      primaryFailure,
      cleanup: () => children.terminateAllThenCleanup(() => {
        rmSync(dataDirs.author, { force: true, recursive: true });
        rmSync(dataDirs.receiver, { force: true, recursive: true });
      }),
      reportSecondaryFailure: (primary, secondary) => {
        process.stderr.write(
          `[rfc64-m2-public-vm] cleanup failure after ${String(primary)}: ${String(secondary)}\n`,
        );
      },
    });
  }
}
