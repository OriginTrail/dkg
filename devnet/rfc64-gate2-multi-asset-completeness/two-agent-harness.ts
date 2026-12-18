import { spawn } from 'node:child_process';
import { expectedNetwork, finalizedEnvironment, type FinalizedMode } from './finalized-mode.ts';
import { mkdtempSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import process from 'node:process';

import { readCleanRepositoryHead } from '../rfc64-persistence-lifecycle/evidence.js';
import { ChildProcessRegistry } from '../rfc64-persistence-lifecycle/process-lifecycle.js';
import { Gate2AgentChild, type Gate2ReadyEvent } from './agent-child.js';
import {
  assertGate2RuntimeManifestEqualV1,
  buildGate2RuntimeManifestV1,
  type Gate2RuntimeManifestV1,
} from './runtime-provenance.ts';

const CLI_ENTRY = resolve(import.meta.dirname, '../../packages/cli/dist/cli.js');
const RUNTIME_LOAD_HOOK = join(import.meta.dirname, 'runtime-load-hook.ts');
const PROCESS_TIMEOUT_MS = 90_000;
const ROLE_MASTER_KEYS = Object.freeze({
  author: '1a'.repeat(32),
  receiver: '2b'.repeat(32),
});

export type Gate2HarnessAgentRoleV1 = 'author' | 'receiver';

export interface Gate2TwoAgentDataDirsV1 {
  readonly author: string;
  readonly receiver: string;
}

export function createGate2TwoAgentDataDirsV1(label: string): Gate2TwoAgentDataDirsV1 {
  if (!/^[a-z0-9-]+$/u.test(label)) throw new TypeError('harness label is not safe');
  return Object.freeze({
    author: mkdtempSync(join(tmpdir(), `dkg-rfc64-${label}-author-`)),
    receiver: mkdtempSync(join(tmpdir(), `dkg-rfc64-${label}-receiver-`)),
  });
}

/** Resolve data paths exactly as the child does: relative to its launched cwd. */
export function resolveGate2HarnessDataDirV1(repoRootInput: string, dataDirInput: string): string {
  if (typeof repoRootInput !== 'string' || repoRootInput.length === 0) {
    throw new TypeError('harness repoRoot is required');
  }
  if (typeof dataDirInput !== 'string' || dataDirInput.length === 0) {
    throw new TypeError('harness dataDir is required');
  }
  return resolve(repoRootInput, dataDirInput);
}

/** Verify one clean source/runtime boundary and return the exact current HEAD. */
export function assertGate2HarnessSourceStateV1(
  repoRoot: string,
  expectedSourceCommit: string,
  expectedManifest: Gate2RuntimeManifestV1,
): string {
  const head = readCleanRepositoryHead(repoRoot);
  exact(head, expectedSourceCommit, 'clean harness source commit');
  assertGate2RuntimeManifestEqualV1(
    buildGate2RuntimeManifestV1(repoRoot, head),
    expectedManifest,
  );
  return head;
}

type LaunchInput = {
  /** Permit the CP2 scale fixture to stage one test-only bulk predecessor. */
  readonly allowBulkCatalogPredecessor?: boolean;
  readonly catalogLocalAgentAddress?: string;
  readonly dataDir: string;
  readonly eventTimeoutMs?: number;
  readonly masterKeyHex?: string;
  /** Harness-only provider delay used to prove mid-transfer failover. */
  readonly bundleServeDelayMs?: number;
  readonly registry: ChildProcessRegistry;
  readonly repoRoot: string;
  readonly role: Gate2HarnessAgentRoleV1;
  readonly runtimeManifestDigest: string;
  readonly sourceCommit: string;
 } & (
  | { readonly role: Gate2HarnessAgentRoleV1; readonly finalizedMode: Extract<FinalizedMode, { kind: 'off' }> }
  | { readonly role: 'receiver'; readonly finalizedMode: FinalizedMode }
);

function gate2Launch(input: LaunchInput) {
  const masterKeyHex = input.masterKeyHex ?? ROLE_MASTER_KEYS[input.role];
  if (!/^[0-9a-f]{64}$/u.test(masterKeyHex)) {
    throw new TypeError('harness agent masterKeyHex must be 32 lowercase hex bytes');
  }
  if (
    input.bundleServeDelayMs !== undefined
    && (
      !Number.isSafeInteger(input.bundleServeDelayMs)
      || input.bundleServeDelayMs < 0
      || input.bundleServeDelayMs > 10_000
    )
  ) {
    throw new TypeError('harness bundleServeDelayMs must be an integer from 0 to 10000');
  }
  const childEnv = { ...process.env };
  delete childEnv.GATE2_TEST_SCAN;
  delete childEnv.NODE_OPTIONS;
  delete childEnv.DKG_RFC64_GATE2_NETWORK_CHAIN_ID;
  delete childEnv.NODE_PATH;
  delete childEnv.TSX_TSCONFIG_PATH;
  const hostIdentity = childEnv.DKG_RFC64_RUNTIME_HOST_IDENTITY ?? hostname();
  if (hostIdentity.length === 0) {
    throw new Error('runtime host identity is unavailable; set DKG_RFC64_RUNTIME_HOST_IDENTITY');
  }
  return {
    tracking: {
      registry: input.registry, role: input.role, runtimeManifestDigest: input.runtimeManifestDigest,
      eventTimeoutMs: input.eventTimeoutMs ?? PROCESS_TIMEOUT_MS,
      expectedKind: input.finalizedMode.kind, expectedChainId: expectedNetwork(input.finalizedMode),
    },
    cwd: input.repoRoot,
    env: {
      ...childEnv,
      DKG_RFC64_GATE2_ADAPTER_DATA_DIR: resolveGate2HarnessDataDirV1(
        input.repoRoot,
        input.dataDir,
      ),
      DKG_RFC64_GATE2_AGENT_MASTER_KEY_HEX: masterKeyHex,
      DKG_RFC64_GATE2_RUNTIME_MANIFEST_DIGEST: input.runtimeManifestDigest,
      DKG_RFC64_GATE2_RUNTIME_SOURCE_COMMIT: input.sourceCommit,
      DKG_RFC64_RUNTIME_HOST_IDENTITY: hostIdentity,
      ...(input.allowBulkCatalogPredecessor === true
        ? { DKG_RFC64_GATE2_ALLOW_BULK_CATALOG_PREDECESSOR: '1' }
        : {}),
      ...(input.bundleServeDelayMs === undefined
        ? {}
        : {
            DKG_RFC64_GATE2_BUNDLE_SERVE_DELAY_MS:
              String(input.bundleServeDelayMs),
          }),
      ...(input.catalogLocalAgentAddress === undefined
        ? {}
        : {
            DKG_RFC64_GATE2_CATALOG_LOCAL_AGENT_ADDRESS:
              input.catalogLocalAgentAddress,
          }),
      ...finalizedEnvironment(input.finalizedMode),
      NODE_ENV: 'production',
    },
  };
}

interface Gate2Fixture {
  readonly fault?: { preload: string; scan: string };
  readonly legacy?: { wire: object | 'none'; expectedKind: 'vm' | 'off'; expectedChainId: string | null };
  readonly timeout: number;
}

export function spawnGate2HarnessAgentV1(input: LaunchInput, fixture?: Gate2Fixture): Gate2AgentChild {
  const { tracking, cwd, env: base } = gate2Launch(input);
  if (!Number.isSafeInteger(tracking.eventTimeoutMs) || tracking.eventTimeoutMs < 1) throw new TypeError('Invalid eventTimeoutMs');
  const env: NodeJS.ProcessEnv = { ...base };
  const { fault, legacy } = fixture ?? {};
  if (fault) env.GATE2_TEST_SCAN = fault.scan;
  if (legacy) {
    if (legacy.wire === 'none') delete env.DKG_RFC64_GATE2_FINALIZED_VM_CONFIG;
    else env.DKG_RFC64_GATE2_FINALIZED_VM_CONFIG = JSON.stringify(legacy.wire);
    env.DKG_RFC64_GATE2_NETWORK_CHAIN_ID = legacy.expectedChainId ?? 'none';
    tracking.expectedKind = legacy.expectedKind;
    tracking.expectedChainId = legacy.expectedChainId;
  }
  const child = spawn(process.execPath, [
    '--import', 'tsx', '--import', RUNTIME_LOAD_HOOK,
    ...(fault ? ['--import', fault.preload] : []),
    CLI_ENTRY, 'rfc64-gate2-adapter', input.role,
  ], {
    cwd, env, ...(fixture && { timeout: fixture.timeout, killSignal: 'SIGKILL' as const }),
  });
  return new Gate2AgentChild({ child, ...tracking });
}

export async function connectGate2HarnessAgentsV1(
  author: Gate2AgentChild,
  receiver: Gate2AgentChild,
  authorReady: Gate2ReadyEvent,
  receiverReady: Gate2ReadyEvent,
  label: string,
): Promise<void> {
  await Promise.all([
    receiver.request('dial', `${label}-receiver-dial-author-v1`, 'dialed', {
      multiaddr: authorReady.multiaddr,
      peerId: authorReady.peerId,
    }),
    author.request('dial', `${label}-author-dial-receiver-v1`, 'dialed', {
      multiaddr: receiverReady.multiaddr,
      peerId: receiverReady.peerId,
    }),
  ]);
}

function exact(actual: unknown, expected: unknown, label: string): void {
  if (actual !== expected) throw new Error(`${label} differs from expected`);
}
