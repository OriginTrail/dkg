import type { RuntimeProcessIdentityV1 } from '../rfc64-runtime-process-evidence.mts';
import type { finalizedReady } from './finalized-mode.ts';
import type {
  AssetRowV1,
  CatalogScopeV1,
} from './src/schema.ts';

export const GATE2_RAW_SCHEMA_VERSION =
  'dkg-rfc64-gate2-multi-asset-evidence-v1' as const;
export const GATE2_VERDICT_SCHEMA_VERSION =
  'dkg-rfc64-gate2-multi-asset-verdict-v1' as const;
export const GATE2_ADAPTER_PROTOCOL_VERSION =
  'dkg-rfc64-gate2-adapter-protocol-v1' as const;
export const GATE2_REAL_DKG_AGENT_ADAPTER_ID = 'real-dkg-agent-gate2-v1' as const;
export const GATE2_AGENT_EVENT_PREFIX = 'RFC64_GATE2_ADAPTER_EVENT ' as const;

export const REQUIRED_PRODUCTION_ADAPTER_OPERATIONS = Object.freeze([
  'publishGenesis',
  'publishExactSetSuccessor',
  'announce',
  'appliedHeadReadback',
  'exactInventoryReadback',
  'terminalFailureReadback',
  'killRestart',
] as const);

export interface Gate2AppliedHeadReadBack {
  readonly appliedInventoryDigest: string;
  readonly catalogVersion: string;
  readonly currentCatalogHeadDigest: string;
  readonly inventoryRowCount: number;
}

export interface Gate2AuthoredInventory {
  readonly catalogScope: CatalogScopeV1;
  readonly declaredCatalogScopeDigest: string;
  readonly catalogHeadDigest: string;
  readonly catalogHeadTotalRows: string;
  readonly signedBucketRowCount: string;
  readonly signedRows: readonly AssetRowV1[];
}

export interface Gate2ReceivedInventory {
  readonly catalogHeadDigest: string;
  readonly declaredInventoryDigest: string;
  readonly inventoryRowCount: number;
  readonly activatedRows: readonly AssetRowV1[];
}

export interface Gate2SemanticReadBack {
  readonly activatedQuadCount: number;
  readonly projectionNQuads: string;
  readonly swmGraph: string;
}

export function appliedReadBackFromInventories(
  authored: Gate2AuthoredInventory,
  received: Gate2ReceivedInventory,
  catalogVersion: string,
): Readonly<Gate2AppliedHeadReadBack> {
  return Object.freeze({
    appliedInventoryDigest: received.declaredInventoryDigest,
    catalogVersion,
    currentCatalogHeadDigest: authored.catalogHeadDigest,
    inventoryRowCount: received.inventoryRowCount,
  });
}

export interface Gate2AgentEvent {
  readonly event: string;
  readonly requestId?: string;
  readonly role: 'author' | 'receiver';
  readonly [key: string]: unknown;
}

export const GATE2_CAPABILITIES = [
  'acceptPolicySnapshot',
  'acceptOpenPolicy',
  'announce',
  'appliedHeadReadback',
  'exactInventoryReadback',
  'publishExactSetSuccessor',
  'publishGenesis',
  'publishPolicyBoundExactSetSuccessor',
  'publishPolicyBoundGenesis',
  'synchronizeCatalogProviders',
  'terminalFailureReadback',
] as const;
export type Gate2Capabilities = Readonly<Record<typeof GATE2_CAPABILITIES[number], boolean>>;

export type Gate2ReadyPayload = ReturnType<typeof finalizedReady> & {
  readonly capabilities: Gate2Capabilities;
  readonly activeChainId: string | null;
  readonly processId: number;
  readonly event: 'ready';
  readonly adapterId: typeof GATE2_REAL_DKG_AGENT_ADAPTER_ID;
  readonly protocolVersion: typeof GATE2_ADAPTER_PROTOCOL_VERSION;
  readonly agentClass: string;
  readonly catalogServiceStarted: boolean;
  readonly startupRepair: null;
  readonly runtimeBuildManifestDigest: string;
  readonly processIdentity: RuntimeProcessIdentityV1;
  readonly peerId: string;
  readonly multiaddr: string;
};

export type Gate2ReadyEvent = Gate2AgentEvent & Gate2ReadyPayload & {
  readonly catalogServiceStarted: true;
  readonly agentClass: 'DKGAgent';
}
