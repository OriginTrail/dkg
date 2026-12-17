import { assertFinalizedReady, finalizedEnvironment, type FinalizedMode } from './finalized-mode.ts';
import { mkdtempSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import process from 'node:process';

import { readCleanRepositoryHead } from '../rfc64-persistence-lifecycle/evidence.js';
import { ChildProcessRegistry } from '../rfc64-persistence-lifecycle/process-lifecycle.js';
import { assertRuntimeProcessIdentityV1 } from '../rfc64-runtime-process-evidence.mts';
import { Gate2AgentChild, type Gate2AgentChildOptions, type Gate2AgentEvent } from './agent-child.js';
import {
  GATE2_ADAPTER_PROTOCOL_VERSION,
  GATE2_REAL_DKG_AGENT_ADAPTER_ID,
} from './model.js';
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

export function spawnGate2HarnessAgentV1(input: {
  /** Permit the CP2 scale fixture to stage one test-only bulk predecessor. */
  readonly allowBulkCatalogPredecessor?: boolean;
  readonly catalogLocalAgentAddress?: string;
  readonly dataDir: string;
  readonly eventTimeoutMs?: number;
  readonly finalizedMode: FinalizedMode;
  readonly masterKeyHex?: string;
  /** Harness-only provider delay used to prove mid-transfer failover. */
  readonly bundleServeDelayMs?: number;
  readonly networkChainId?: string;
  readonly registry: ChildProcessRegistry;
  readonly repoRoot: string;
  readonly role: Gate2HarnessAgentRoleV1;
  readonly runtimeManifestDigest: string;
  readonly sourceCommit: string;
}, launch: (options: Gate2AgentChildOptions) => Gate2AgentChild = options => new Gate2AgentChild(options)): Gate2AgentChild {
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
  delete childEnv.NODE_OPTIONS;
  delete childEnv.NODE_PATH;
  delete childEnv.TSX_TSCONFIG_PATH;
  const hostIdentity = childEnv.DKG_RFC64_RUNTIME_HOST_IDENTITY ?? hostname();
  if (hostIdentity.length === 0) {
    throw new Error('runtime host identity is unavailable; set DKG_RFC64_RUNTIME_HOST_IDENTITY');
  }
  const { role, runtimeManifestDigest, finalizedMode: { kind } } = input;
  return launch({
    validateReady: event => assertGate2HarnessReadyV1(event, role, runtimeManifestDigest, kind),
    eventTimeoutMs: input.eventTimeoutMs ?? PROCESS_TIMEOUT_MS,
    registry: input.registry,
    role: input.role,
    spawn: {
      command: process.execPath,
      args: [
        '--import',
        'tsx',
        '--import',
        RUNTIME_LOAD_HOOK,
        CLI_ENTRY,
        'rfc64-gate2-adapter',
        input.role,
      ],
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
        ...(input.networkChainId === undefined
          ? {}
          : { DKG_RFC64_GATE2_NETWORK_CHAIN_ID: input.networkChainId }),
        ...finalizedEnvironment(input.finalizedMode),
        NODE_ENV: 'production',
      },
    },
  });
}

export function assertGate2HarnessReadyV1(
  event: Gate2AgentEvent,
  expectedRole: Gate2HarnessAgentRoleV1,
  runtimeManifestDigest: string,
  expectedKind: FinalizedMode['kind'],
): void {
  assertFinalizedReady(event, expectedKind);
  exact(event.role, expectedRole, 'ready role');
  exact(event.adapterId, GATE2_REAL_DKG_AGENT_ADAPTER_ID, 'ready adapter');
  exact(event.protocolVersion, GATE2_ADAPTER_PROTOCOL_VERSION, 'ready protocol');
  exact(event.agentClass, 'DKGAgent', 'ready agent class');
  exact(event.catalogServiceStarted, true, 'ready catalog service');
  exact(event.startupRepair, null, 'ready startup repair');
  exact(event.runtimeBuildManifestDigest, runtimeManifestDigest, 'ready runtime manifest');
  assertRuntimeProcessIdentityV1(event.processIdentity, 'ready process identity');
  requiredString(event.peerId, 'ready peer ID');
  const multiaddr = requiredString(event.multiaddr, 'ready multiaddr');
  if (!multiaddr.includes('/tcp/')) throw new Error('ready multiaddr is not TCP');
}

export async function connectGate2HarnessAgentsV1(
  author: Gate2AgentChild,
  receiver: Gate2AgentChild,
  authorReady: Gate2AgentEvent,
  receiverReady: Gate2AgentEvent,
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

function requiredString(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.length === 0) throw new TypeError(`${label} is missing`);
  return value;
}

function exact(actual: unknown, expected: unknown, label: string): void {
  if (actual !== expected) throw new Error(`${label} differs from expected`);
}
