import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { existsSync } from 'node:fs';
import { chmod, chown, mkdir, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { homedir, tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { dkgAuthTokenPath } from '@origintrail-official/dkg-core';
import { computeNetworkId } from '../../core/src/genesis.js';
import {
  loadNetworkConfig,
  loadConfig,
  assertAuthorityIndexConfigPlacement,
  DkgHomeFiles,
  removePid,
  removeApiPort,
  saveConfig,
  writePid,
  writeApiPort,
  readPid,
  readApiPort,
  ensureDkgDir,
  configExists,
  readNodeRoleFromConfigSync,
  isDkgMonorepo,
  dkgDir,
  classifyMonorepoInit,
  sharedHomeInitGate,
  repoDir,
  inferNetworkConfigNameFromChainId,
  listBundledNetworkConfigNames,
  loadResolvedNetworkConfig,
  loadNetworkRegistryFromRoots,
  resolveKnownNetworkConfigName,
  resolveNetworkConfigName,
  resolveAutoUpdateConfig,
  resolveAutoUpdateSource,
  resolveUpdatePreferences,
  resolveContextGraphSubscriptionRehydrationEnabled,
  approvalPolicyMigrationWarning,
  resolveApprovalPolicy,
  resolveChainConfig,
  resolveReadyChainConfig,
  resolveRfc64CatalogActivations,
  resolveRfc64PublicCatalogActivation,
  resolveRfc64PublicCatalogActivationChainIdentityV1,
  resolveStorageAckTiming,
} from '../src/config.js';
import { daemonState } from '../src/daemon/state.js';
import { resolveDaemonUpdateMode } from '../src/daemon/auto-update-polling.js';
import { rfc64PublicCatalogPolicy as policy } from './helpers/rfc64-public-catalog.js';
import { anotherGroup } from './_helpers/file-groups.js';

describe('raw authority index placement', () => {
  it.each([undefined, null, false, 3, 'core', []])('preserves non-mapping core behavior for %j', (core) => {
    expect(() => assertAuthorityIndexConfigPlacement({ core })).not.toThrow();
  });

  it('rejects an own misplaced policy before config validation', () => {
    expect(() => assertAuthorityIndexConfigPlacement({ core: { authorityIndex: {} } }))
      .toThrow('core.authorityIndex is not supported');
    expect(() => assertAuthorityIndexConfigPlacement({ core: {} })).not.toThrow();
  });
});

describe('resolveContextGraphSubscriptionRehydrationEnabled', () => {
  it('defaults to enabled and preserves explicit config values', () => {
    expect(resolveContextGraphSubscriptionRehydrationEnabled(undefined, undefined)).toBe(true);
    expect(resolveContextGraphSubscriptionRehydrationEnabled(true, undefined)).toBe(true);
    expect(resolveContextGraphSubscriptionRehydrationEnabled(false, undefined)).toBe(false);
  });

  it('lets the strict environment override win', () => {
    for (const value of ['1', 'true', ' TRUE ']) {
      expect(resolveContextGraphSubscriptionRehydrationEnabled(false, value)).toBe(true);
    }
    for (const value of ['0', 'false', ' FALSE ']) {
      expect(resolveContextGraphSubscriptionRehydrationEnabled(true, value)).toBe(false);
    }
  });

  it('rejects invalid environment and persisted config values', () => {
    expect(() => resolveContextGraphSubscriptionRehydrationEnabled(true, 'yes')).toThrow(
      'DKG_CONTEXT_GRAPH_SUBSCRIPTION_REHYDRATION_ENABLED must be one of 1, 0, true, or false',
    );
    expect(() => resolveContextGraphSubscriptionRehydrationEnabled(true, '')).toThrow(
      'DKG_CONTEXT_GRAPH_SUBSCRIPTION_REHYDRATION_ENABLED',
    );
    expect(() => resolveContextGraphSubscriptionRehydrationEnabled('false', undefined)).toThrow(
      'contextGraphSubscriptionRehydrationEnabled must be a boolean',
    );
  });
});

describe('resolveRfc64PublicCatalogActivation', () => {
  const chainIdentity = resolveRfc64PublicCatalogActivationChainIdentityV1('otp:20430');

  it('is fail-closed when omitted or explicitly disabled', () => {
    expect(resolveRfc64PublicCatalogActivation({}, chainIdentity)).toEqual({
      enabled: false,
      rollout: { killSwitch: false, defaultMode: 'catalog', contextGraphModes: {} },
      selectedContextGraphs: [],
    });
    expect(resolveRfc64PublicCatalogActivation({
      rfc64PublicCatalog: { enabled: false },
    }, chainIdentity)).toEqual({
      enabled: false,
      rollout: { killSwitch: false, defaultMode: 'catalog', contextGraphModes: {} },
      selectedContextGraphs: [],
    });
    expect(resolveRfc64PublicCatalogActivation({
      rfc64PublicCatalog: {
        enabled: false,
        deploymentProfile: {
          networkId: 'otp:20430',
          assertedAtChainId: '20430',
          assertedAtKav10Address: `0x${'22'.repeat(20)}`,
        },
        autoPublish: {
          peers: ['12D3KooIgnored'],
          catalogIssuerDelegationExpiresAt: '1893456000000',
        },
        bootstrap: {
          acceptedPublicPolicies: [policy('ignored-disabled-selection')],
        },
      },
    }, chainIdentity)).toEqual({
      enabled: false,
      rollout: { killSwitch: false, defaultMode: 'catalog', contextGraphModes: {} },
      selectedContextGraphs: [],
    });
  });

  it('derives the exact durable and auto-publish allowlist from the pinned manifest', () => {
    const resolved = resolveRfc64PublicCatalogActivation({
      rfc64PublicCatalog: {
        enabled: true,
        autoPublish: {
          peers: ['12D3KooReceiver'],
          catalogIssuerDelegationExpiresAt: '1893456000000',
        },
        bootstrap: {
          acceptedPublicPolicies: [policy('selected-a'), policy('selected-b')],
          retryIntervalMs: 30_000,
        },
      } as any,
    }, chainIdentity);

    expect(resolved).toMatchObject({
      enabled: true,
      selectedContextGraphs: ['selected-a', 'selected-b'],
      autoPublish: {
        peers: ['12D3KooReceiver'],
      },
    });
  });

  it('activates a valid selected manifest without a redundant enabled switch', () => {
    const resolved = resolveRfc64PublicCatalogActivation({
      rfc64PublicCatalog: {
        bootstrap: {
          acceptedPublicPolicies: [policy('selected-by-manifest')],
        },
      },
    }, chainIdentity);

    expect(resolved).toMatchObject({
      enabled: true,
      selectedContextGraphs: ['selected-by-manifest'],
    });
  });

  it('still rejects a non-boolean enabled value', () => {
    expect(() => resolveRfc64PublicCatalogActivation({
      rfc64PublicCatalog: {
        enabled: 'true',
        bootstrap: {
          acceptedPublicPolicies: [policy('selected-invalid-switch')],
        },
      } as any,
    }, chainIdentity)).toThrow(/enabled must be a boolean/u);
  });

  it('keeps receiver-only activation selected while leaving auto-publish absent', () => {
    const resolved = resolveRfc64PublicCatalogActivation({
      rfc64PublicCatalog: {
        enabled: true,
        bootstrap: {
          acceptedPublicPolicies: [policy('selected-receiver')],
        },
      },
    }, chainIdentity);

    expect(resolved).toMatchObject({
      enabled: true,
      selectedContextGraphs: ['selected-receiver'],
      autoPublish: undefined,
    });
    expect(resolved.bootstrap?.acceptedPublicPolicies[0]?.policyEnvelope.payload.contextGraphId)
      .toBe('selected-receiver');
  });

  it('rejects activation without a selected policy and rejects a second allowlist', () => {
    expect(() => resolveRfc64PublicCatalogActivation({
      rfc64PublicCatalog: { enabled: true },
    }, chainIdentity)).toThrow(/non-empty bootstrap/u);
    expect(() => resolveRfc64PublicCatalogActivation({
      rfc64PublicCatalog: {
        enabled: true,
        autoPublish: {
          contextGraphIds: ['different-selection'],
          peers: [],
          catalogIssuerDelegationExpiresAt: '1893456000000',
        },
        bootstrap: { acceptedPublicPolicies: [policy('selected-a')] },
      } as any,
    }, chainIdentity)).toThrow(/derived from the bootstrap manifest/u);
    expect(() => resolveRfc64PublicCatalogActivation({
      rfc64PublicCatalog: {
        enabled: true,
        bootstrap: {
          acceptedPublicPolicies: [policy('selected-a'), policy('selected-a')],
        },
      } as any,
    }, chainIdentity)).toThrow(/policies must be unique by graph/u);
  });

  it('rejects unknown root activation fields instead of silently changing mode', () => {
    expect(() => resolveRfc64PublicCatalogActivation({
      rfc64PublicCatalog: {
        enabled: true,
        autoPublsih: {
          peers: ['12D3KooReceiver'],
          catalogIssuerDelegationExpiresAt: '1893456000000',
        },
        bootstrap: {
          acceptedPublicPolicies: [policy('selected-a')],
        },
      } as any,
    }, chainIdentity)).toThrow(/unknown fields/u);
  });

  it('rejects manifests and deployment overrides for another network', () => {
    const activation = {
      rfc64PublicCatalog: {
        enabled: true,
        bootstrap: {
          acceptedPublicPolicies: [policy('selected-a')],
        },
      },
    };
    expect(() => resolveRfc64PublicCatalogActivation(
      activation,
      resolveRfc64PublicCatalogActivationChainIdentityV1(undefined),
    )).toThrow(/requires an effective network id/u);
    expect(() => resolveRfc64PublicCatalogActivation(
      activation,
      resolveRfc64PublicCatalogActivationChainIdentityV1('none'),
    )).toThrow(/requires a numeric EVM chain id/u);

    expect(() => resolveRfc64PublicCatalogActivation(
      activation,
      {
        networkId: chainIdentity.networkId,
        evmChainId: '20431' as typeof chainIdentity.evmChainId,
      },
    )).toThrow(/network and EVM chain ids differ/u);

    expect(() => resolveRfc64PublicCatalogActivation({
      rfc64PublicCatalog: {
        enabled: true,
        bootstrap: {
          acceptedPublicPolicies: [policy('selected-a', 'base:84532')],
        },
      },
    }, chainIdentity)).toThrow(/policy network differs/u);

    expect(() => resolveRfc64PublicCatalogActivation({
      rfc64PublicCatalog: {
        enabled: true,
        deploymentProfile: {
          networkId: 'base:84532',
          assertedAtChainId: '84532',
          assertedAtKav10Address: `0x${'22'.repeat(20)}`,
        },
        bootstrap: {
          acceptedPublicPolicies: [policy('selected-a')],
        },
      },
    }, chainIdentity)).toThrow(/deployment network differs/u);

    expect(() => resolveRfc64PublicCatalogActivation({
      rfc64PublicCatalog: {
        enabled: true,
        deploymentProfile: {
          networkId: 'otp:20430',
          assertedAtChainId: '20431',
          assertedAtKav10Address: `0x${'22'.repeat(20)}`,
        },
        bootstrap: {
          acceptedPublicPolicies: [policy('selected-a')],
        },
      },
    }, chainIdentity)).toThrow(/deployment EVM chain id differs/u);
  });
});

describe('classifyMonorepoInit (dkg init monorepo home guard — issue #960)', () => {
  const npmHome = '/home/u/.dkg';
  const devHome = '/home/u/.dkg-dev';

  it('npm install (not a monorepo) → not-monorepo (no notice)', () => {
    expect(classifyMonorepoInit({ isMonorepo: false, dkgHomeEnv: undefined, resolvedHome: npmHome, npmHome }))
      .toBe('not-monorepo');
  });

  it('explicit DKG_HOME → explicit-home (user choice, bypass)', () => {
    expect(classifyMonorepoInit({ isMonorepo: true, dkgHomeEnv: '/tmp/scratch', resolvedHome: '/tmp/scratch', npmHome }))
      .toBe('explicit-home');
  });

  it('whitespace-only DKG_HOME is treated as unset', () => {
    expect(classifyMonorepoInit({ isMonorepo: true, dkgHomeEnv: '   ', resolvedHome: devHome, npmHome }))
      .toBe('dev-home');
  });

  it('monorepo, no ~/.dkg config → dev-home (resolves to ~/.dkg-dev): proceed', () => {
    expect(classifyMonorepoInit({ isMonorepo: true, dkgHomeEnv: undefined, resolvedHome: devHome, npmHome }))
      .toBe('dev-home');
  });

  it('monorepo, ~/.dkg config present → shared-npm-home (resolver fell back to ~/.dkg): gated opt-in', () => {
    expect(classifyMonorepoInit({ isMonorepo: true, dkgHomeEnv: undefined, resolvedHome: npmHome, npmHome }))
      .toBe('shared-npm-home');
  });
});

describe('sharedHomeInitGate (dkg init shared ~/.dkg opt-in — issue #960 round-3)', () => {
  it('--yes → proceed (explicit non-interactive opt-in, regardless of TTY)', () => {
    expect(sharedHomeInitGate({ yes: true, isTty: false })).toBe('proceed');
    expect(sharedHomeInitGate({ yes: true, isTty: true })).toBe('proceed');
  });

  it('interactive TTY, no --yes → prompt (ask before touching ~/.dkg)', () => {
    expect(sharedHomeInitGate({ yes: false, isTty: true })).toBe('prompt');
  });

  it('non-interactive, no --yes → refuse (cannot ask; must not silently overwrite)', () => {
    expect(sharedHomeInitGate({ yes: false, isTty: false })).toBe('refuse');
  });
});

describe('resolveStorageAckTiming', () => {
  it.each(['handlerDeadlineMs', 'sendTimeoutMs', 'maxConcurrentCollections'] as const)(
    'rejects an incomplete resolved handoff missing %s before applying the environment', (field) => {
      const timing = { ...resolveStorageAckTiming() };
      Reflect.deleteProperty(timing, field);
      expect(() => resolveStorageAckTiming(timing, 'storageAck', undefined, '0'))
        .toThrow(/requires all resolved timing values/);
    },
  );

  it('validates the sender against the environment before accepting a fallback', () => {
    expect(() => resolveStorageAckTiming({ sendTimeoutMs: 20_000 }, 'storageAck', 0, '65000')).toThrow(/sendTimeoutMs/);
    expect(() => resolveStorageAckTiming(undefined, 'storageAck', 0, '-1')).toThrow(/DKG_STORAGE_ACK_HANDLER_DEADLINE_MS/);
  });

  it('rejects a timer overflow including the derived safety margin', () => {
    const max = 2_147_483_647;
    expect(() => resolveStorageAckTiming(undefined, 'storageAck', 0, String(max + 1))).toThrow(/handlerDeadlineMs/);
    expect(() => resolveStorageAckTiming(undefined, 'storageAck', max - 4999)).toThrow(/sendTimeoutMs/);
    expect(() => resolveStorageAckTiming({ sendTimeoutMs: max + 1, handlerDeadlineMs: 0 })).toThrow(/sendTimeoutMs/);
    expect(resolveStorageAckTiming(undefined, 'storageAck', max - 5000).sendTimeoutMs).toBe(max);
  });

  it('returns the stock 15s handler deadline and 20s send timeout when unset', () => {
    expect(resolveStorageAckTiming()).toMatchObject({
      handlerDeadlineMs: 15_000,
      sendTimeoutMs: 20_000,
      maxConcurrentCollections: 1,
    });
  });

  it('validates the top-level fallback with the configured sender and concurrency', () => {
    expect(resolveStorageAckTiming({ maxConcurrentCollections: 3 }, 'storageAck', 55_000)).toMatchObject({
      handlerDeadlineMs: 55_000, sendTimeoutMs: 60_000, maxConcurrentCollections: 3,
    });
    expect(() => resolveStorageAckTiming({ sendTimeoutMs: 20_000 }, 'storageAck', 55_000)).toThrow(/sendTimeoutMs/);
    expect(() => resolveStorageAckTiming(undefined, 'storageAck', -1)).toThrow(/handlerDeadlineMs/);
    expect(resolveStorageAckTiming({ handlerDeadlineMs: 0 }, 'storageAck', 40_000).handlerDeadlineMs).toBe(0);
  });

  it('normalizes a raised handler-only deadline by preserving the 5s send margin', () => {
    expect(resolveStorageAckTiming({ handlerDeadlineMs: 55_000 })).toMatchObject({
      handlerDeadlineMs: 55_000,
      sendTimeoutMs: 60_000,
      maxConcurrentCollections: 1,
    });
  });

  it('allows handlerDeadlineMs: 0 to disable the handler deadline', () => {
    expect(resolveStorageAckTiming({ handlerDeadlineMs: 0 })).toMatchObject({
      handlerDeadlineMs: 0,
      sendTimeoutMs: 20_000,
      maxConcurrentCollections: 1,
    });
    expect(resolveStorageAckTiming({ handlerDeadlineMs: 0, sendTimeoutMs: 10_000 })).toMatchObject({
      handlerDeadlineMs: 0,
      sendTimeoutMs: 10_000,
      maxConcurrentCollections: 1,
    });
  });

  it('defaults ACK collection concurrency to one and accepts an explicit positive limit', () => {
    expect(resolveStorageAckTiming({ maxConcurrentCollections: 4 }).maxConcurrentCollections).toBe(4);
    expect(() => resolveStorageAckTiming({ maxConcurrentCollections: 0 })).toThrow(
      /storageAck\.maxConcurrentCollections must be a positive safe integer/,
    );
  });

  it('rejects explicitly misaligned handler/send pairs', () => {
    expect(() => resolveStorageAckTiming({
      handlerDeadlineMs: 60_000,
      sendTimeoutMs: 30_000,
    })).toThrow(/storageAck\.sendTimeoutMs must be at least 5000ms greater/);
  });

  it('rejects negative handler deadline disables', () => {
    expect(() => resolveStorageAckTiming({
      handlerDeadlineMs: -1,
    })).toThrow(/storageAck\.handlerDeadlineMs must be a non-negative safe integer/);
  });

  it('rejects malformed storageAck blocks instead of silently defaulting', () => {
    expect(() => resolveStorageAckTiming('60000' as any)).toThrow(/storageAck must be an object/);
  });
});

describe('removePid / removeApiPort (catch path)', () => {
  it('removePid does not throw when pid file does not exist (ENOENT)', async () => {
    await expect(removePid()).resolves.toBeUndefined();
  });

  it('removeApiPort does not throw when api.port file does not exist (ENOENT)', async () => {
    await expect(removeApiPort()).resolves.toBeUndefined();
  });

  it('removePid removes existing pid file', async () => {
    await ensureDkgDir();
    await writePid(12345);
    await expect(removePid()).resolves.toBeUndefined();
    expect(await readPid()).toBeNull();
  });

  it('removeApiPort removes existing api.port file', async () => {
    await ensureDkgDir();
    await writeApiPort(9200);
    await expect(removeApiPort()).resolves.toBeUndefined();
    expect(await readApiPort()).toBeNull();
  });
});

describe('loadNetworkConfig', () => {
  it('keeps a valid requested network available when an unrelated overlay is malformed', async () => {
    const root = join(tmpdir(), `dkg-network-registry-${randomBytes(8).toString('hex')}`);
    await mkdir(join(root, 'network'), { recursive: true });
    try {
      await writeFile(join(root, 'network', 'testnet.json'), JSON.stringify({
        networkName: 'Fixture Testnet',
        relays: [],
        defaultNodeRole: 'edge',
      }));
      await writeFile(join(root, 'network', 'experimental.json'), '{not-json');

      const registry = loadNetworkRegistryFromRoots([root]);
      expect(registry.testnet?.networkName).toBe('Fixture Testnet');
      expect(registry.experimental).toBeUndefined();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('loads network/testnet.json with correct shape when run from repo', async () => {
    const config = await loadNetworkConfig();
    if (!config) {
      expect(config).toBeNull();
      return;
    }
    expect(typeof config.networkName).toBe('string');
    expect(config.networkName.length).toBeGreaterThan(0);
    expect(Array.isArray(config.relays)).toBe(true);
    expect(config.relays.length).toBeGreaterThan(0);
    expect(config.relays[0]).toMatch(/^\/ip4\/\d+\.\d+\.\d+\.\d+\/tcp\/\d+\/p2p\/12D3KooW/);
    expect(config.defaultNodeRole).toMatch(/^edge|core$/);
    if (config.chain) {
      expect(config.chain.type).toBe('evm');
      expect(typeof config.chain.rpcUrl).toBe('string');
      expect(config.chain.rpcUrl.length).toBeGreaterThan(0);
      expect(typeof config.chain.hubAddress).toBe('string');
      expect(typeof config.chain.chainId).toBe('string');
    }
  });

  it('includes faucet config with valid URL and mode when present', async () => {
    const config = await loadNetworkConfig();
    if (!config) {
      expect(config).toBeNull();
      return;
    }
    if (config.faucet) {
      expect(config.faucet.url).toMatch(/^https?:\/\//);
      expect(typeof config.faucet.mode).toBe('string');
      expect(config.faucet.mode.length).toBeGreaterThan(0);
    }
  });

  it('loads a specific network by name', async () => {
    const { _resetNetworkConfigCache } = await import('../src/config.js');
    _resetNetworkConfigCache();
    const config = await loadNetworkConfig('testnet');
    if (!config) {
      expect(config).toBeNull();
      return;
    }
    expect(config.networkName).toBe('DKG V10 Base Testnet');
    expect((config as any).genesisId).toBe('base-testnet');
    expect(config.networkId).toBe('7449c543ff04a550b2dafa999fe8ee577a00b212023bb4d4244e8d58a4792c7b');
    expect(config.defaultContextGraphs).toEqual([]);
    // OT-RFC-27: the testnet Marketplace Context Graph, the default for a node whose config names none.
    expect((config as any).marketplace).toEqual({ contextGraphId: 'testnet-marketplace' });
  });

  it('names a testnet Marketplace Context Graph id, not the placeholder', async () => {
    const { _resetNetworkConfigCache } = await import('../src/config.js');
    _resetNetworkConfigCache();
    const config = await loadNetworkConfig('testnet');
    if (!config) {
      expect(config).toBeNull();
      return;
    }
    // A format check only: the placeholder cannot ship. Whether the graph exists and admits nodes is a fact of the
    // live testnet, checked when the id is filled in, not something a unit test can show.
    expect((config as any).marketplace?.contextGraphId).not.toMatch(/^FILL_IN_/);
  });

  it('loads mainnet prep configs without activating testnet genesis or relays', async () => {
    const { _resetNetworkConfigCache } = await import('../src/config.js');
    const testnetNetworkId = '7449c543ff04a550b2dafa999fe8ee577a00b212023bb4d4244e8d58a4792c7b';
    const sharedMainnetPrep = {
      genesisVersion: 1,
      relays: [
        '/ip4/178.105.87.39/tcp/9090/p2p/PEER_ID_SOLARIS',
        '/ip4/178.105.105.102/tcp/9090/p2p/PEER_ID_LUNARIS',
        '/ip4/178.156.214.4/tcp/9090/p2p/PEER_ID_ORIONIS',
        '/ip4/178.105.111.185/tcp/9090/p2p/PEER_ID_KEPLER',
      ],
      defaultContextGraphs: [],
      defaultNodeRole: 'edge',
      // Mainnet tracks a dedicated `mainnet` dist-tag channel (stable-only),
      // NOT `latest` — so no node ever follows whatever `latest` points at.
      autoUpdate: {
        enabled: true,
        repo: 'OriginTrail/dkg',
        branch: 'main',
        checkIntervalMinutes: 5,
        channel: 'mainnet',
        allowPrerelease: false,
      },
    };
    _resetNetworkConfigCache();
    const testnetConfig = await loadNetworkConfig('testnet');
    const testnetRelays = testnetConfig?.relays ?? [];
    const mainnets = [
      {
        name: 'mainnet-base',
        networkName: 'DKG V10 Base Mainnet',
        genesisId: 'base-mainnet',
        networkId: '562ea760dbe27fb4233d58dfc958bbddf844b82596ec3d51dff98718e6bf61ca',
        chainName: 'base',
        chainId: 'base:8453',
        rpcUrl: 'https://mainnet.base.org',
        // Default multi-RPC backups shipped with the overlay (failover engine).
        rpcUrls: ['https://base-rpc.publicnode.com', 'https://base.gateway.tenderly.co'],
        walletRpcUrls: ['https://mainnet.base.org', 'https://base-rpc.publicnode.com', 'https://base.drpc.org'],
        hubAddress: '0x99Aa571fD5e681c2D27ee08A7b7989DB02541d13',
        // Relays populated + pre-deployment gate lifted (#1292).
        pending: false,
        // OT-RFC-27: the Base mainnet Marketplace Context Graph, the default for a node whose config names none.
        marketplace: { contextGraphId: 'mainnet-base-marketplace' },
      },
      {
        name: 'mainnet-gnosis',
        networkName: 'DKG V10 Gnosis Mainnet',
        genesisId: 'gnosis-mainnet',
        networkId: 'e08a9fb72a648ec2eb2fd9c152ded90a8ad67bb56f27df4781d9bb7e261fb7a7',
        chainName: 'gnosis',
        chainId: 'gnosis:100',
        rpcUrl: 'https://rpc.gnosischain.com',
        // Default multi-RPC backups shipped with the overlay (failover engine).
        rpcUrls: ['https://gnosis-rpc.publicnode.com', 'https://gnosis.drpc.org'],
        walletRpcUrls: ['https://rpc.gnosischain.com', 'https://gnosis-rpc.publicnode.com', 'https://gnosis.drpc.org'],
        hubAddress: '0x882D0BF07F956b1b94BBfe9E77F47c6fc7D4EC8f',
        // Relays populated + pre-deployment gate lifted (#1292).
        pending: false,
      },
      {
        name: 'mainnet-neuroweb',
        networkName: 'DKG V10 NeuroWeb Mainnet',
        genesisId: 'neuroweb-mainnet',
        networkId: '83698bd2a305d6261169bfe96dd7c2f8aa9d24bee92150eee949a9a89bb68729',
        chainName: 'neuroweb',
        chainId: 'neuroweb:2043',
        rpcUrl: 'https://astrosat-parachain-rpc.origin-trail.network',
        hubAddress: '0x0957e25BD33034948abc28204ddA54b6E1142D6F',
        // Relays not provisioned yet — still pre-deployment gated.
        pending: true,
      },
    ];

    for (const expected of mainnets) {
      _resetNetworkConfigCache();
      const config = await loadNetworkConfig(expected.name);
      expect(config).not.toBeNull();
      const cfg = config! as any;

      // Invariants for every mainnet preset, gated or live: it must never
      // inherit the testnet genesis/relays, and its identity + chain wiring
      // must match the committed values.
      expect(cfg.networkId).not.toBe(testnetNetworkId);
      expect(cfg.relays).not.toEqual(testnetRelays);
      // OT-RFC-27: Base mainnet names its Marketplace Context Graph; the other mainnets name none yet.
      expect(cfg.marketplace).toEqual(expected.marketplace);
      expect(cfg.networkName).toBe(expected.networkName);
      expect(cfg.genesisId).toBe(expected.genesisId);
      expect(cfg.networkId).toBe(expected.networkId);
      expect(await computeNetworkId(expected.genesisId)).toBe(expected.networkId);
      // Active networks (base/gnosis) ship default rpcUrls backups so the
      // failover engine is enabled out of the box; the pre-deployment-gated
      // neuroweb overlay intentionally stays single-RPC (no rpcUrls key).
      expect(cfg.chain).toEqual({
        name: expected.chainName,
        type: 'evm',
        chainId: expected.chainId,
        rpcUrl: expected.rpcUrl,
        ...(expected.rpcUrls ? { rpcUrls: expected.rpcUrls } : {}),
        ...(expected.walletRpcUrls ? { walletRpcUrls: expected.walletRpcUrls } : {}),
        hubAddress: expected.hubAddress,
      });
      // Non-relay prep fields are identical across all mainnets regardless of
      // readiness (relays are asserted per-readiness below).
      expect({
        genesisVersion: cfg.genesisVersion,
        defaultContextGraphs: cfg.defaultContextGraphs,
        defaultNodeRole: cfg.defaultNodeRole,
        autoUpdate: cfg.autoUpdate,
      }).toEqual({
        genesisVersion: sharedMainnetPrep.genesisVersion,
        defaultContextGraphs: sharedMainnetPrep.defaultContextGraphs,
        defaultNodeRole: sharedMainnetPrep.defaultNodeRole,
        autoUpdate: sharedMainnetPrep.autoUpdate,
      });

      if (expected.pending) {
        // Still pre-deployment: the readiness gate (config.ts) refuses these
        // via the `_status` marker AND the placeholder relay PeerIDs.
        expect(cfg._status).toMatch(/pre-deployment: replace PEER_ID_\* relay values before enabling/);
        expect(cfg._status).not.toContain('PLACEHOLDER_MAINNET_NETWORK_ID');
        expect(cfg.relays).toEqual(sharedMainnetPrep.relays);
        for (const relay of cfg.relays) {
          expect(relay).toMatch(/^\/ip4\/178\./);
          expect(relay).toMatch(/\/p2p\/PEER_ID_/);
        }
      } else {
        // Live: pre-deployment gate lifted — no `_status`, and every relay
        // carries a real libp2p PeerID (no placeholder), so the node boots.
        expect(cfg._status).toBeUndefined();
        expect(cfg.relays.length).toBeGreaterThan(0);
        for (const relay of cfg.relays) {
          expect(relay).not.toContain('PEER_ID_');
          expect(relay).toMatch(/^\/ip4\/\d+\.\d+\.\d+\.\d+\/tcp\/\d+\/p2p\/12D3KooW[1-9A-HJ-NP-Za-km-z]+$/);
        }
      }
    }
  });

  it('returns null when network config file does not exist', async () => {
    const { _resetNetworkConfigCache } = await import('../src/config.js');
    _resetNetworkConfigCache();
    const config = await loadNetworkConfig('nonexistent-network');
    expect(config).toBeNull();
  });

});

describe('isDkgMonorepo', () => {
  it('returns true when running from the DKG monorepo', () => {
    const result = isDkgMonorepo();
    if (repoDir() === null) {
      expect(result).toBe(false);
    } else {
      expect(result).toBe(true);
    }
  });
});

describe('dkgDir', () => {
  const origHome = process.env.DKG_HOME;
  const origOsHome = process.env.HOME;
  const origUserProfile = process.env.USERPROFILE;

  afterEach(() => {
    if (origHome === undefined) delete process.env.DKG_HOME;
    else process.env.DKG_HOME = origHome;
    if (origOsHome === undefined) delete process.env.HOME;
    else process.env.HOME = origOsHome;
    if (origUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = origUserProfile;
  });

  it('returns ~/.dkg-dev when in monorepo without existing ~/.dkg/config.json, else ~/.dkg', () => {
    delete process.env.DKG_HOME;
    const hasExistingConfig = existsSync(join(homedir(), '.dkg', 'config.json'));
    if (hasExistingConfig) {
      expect(dkgDir()).toMatch(/\.dkg$/);
    } else {
      expect(dkgDir()).toMatch(/\.dkg-dev$/);
    }
  });

  it('respects DKG_HOME override', () => {
    process.env.DKG_HOME = '/tmp/custom-dkg';
    expect(dkgDir()).toBe('/tmp/custom-dkg');
  });

  it('uses ~/.dkg-dev for monorepo config writes when ~/.dkg/config.json is absent', async () => {
    delete process.env.DKG_HOME;
    const tempHome = join(tmpdir(), `dkg-cli-config-home-${randomBytes(4).toString('hex')}`);
    await mkdir(tempHome, { recursive: true });
    process.env.HOME = tempHome;
    process.env.USERPROFILE = tempHome;
    try {
      const expected = isDkgMonorepo()
        ? join(tempHome, '.dkg-dev')
        : join(tempHome, '.dkg');
      expect(dkgDir()).toBe(expected);
      expect(dkgAuthTokenPath(dkgDir())).toBe(join(expected, 'auth.token'));
    } finally {
      await rm(tempHome, { recursive: true, force: true });
    }
  });

  it('uses ~/.dkg for monorepo config writes when ~/.dkg/config.json already exists', async () => {
    delete process.env.DKG_HOME;
    const tempHome = join(tmpdir(), `dkg-cli-config-home-${randomBytes(4).toString('hex')}`);
    const dkgHome = join(tempHome, '.dkg');
    await mkdir(dkgHome, { recursive: true });
    await writeFile(join(dkgHome, 'config.json'), '{}\n');
    process.env.HOME = tempHome;
    process.env.USERPROFILE = tempHome;
    try {
      expect(dkgDir()).toBe(dkgHome);
    } finally {
      await rm(tempHome, { recursive: true, force: true });
    }
  });
});

describe('saveConfig file access', () => {
  const origHome = process.env.DKG_HOME;
  let tempDir = '';

  beforeEach(async () => {
    tempDir = join(tmpdir(), `dkg-config-access-${randomBytes(4).toString('hex')}`);
    await mkdir(tempDir, { recursive: true });
    process.env.DKG_HOME = tempDir;
  });

  afterEach(async () => {
    if (origHome === undefined) delete process.env.DKG_HOME;
    else process.env.DKG_HOME = origHome;
    if (tempDir) await rm(tempDir, { recursive: true, force: true });
  });

  it("makes config.json on a node set up from config.yaml with config.yaml's owner, group and permissions", async () => {
    const files = new DkgHomeFiles();
    const group = await anotherGroup(tempDir);
    // Readable by its owner alone, or by its group too. The permissions are given once the file has its owner and
    // group, so the process's umask takes none of them away.
    for (const mode of [0o600, 0o640]) {
      await rm(files.configPath, { force: true });
      await writeFile(files.configYamlPath, 'nodeRole: core\n');
      await chmod(files.configYamlPath, mode);
      const { uid } = await stat(files.configYamlPath);
      await chown(files.configYamlPath, uid, group);
      await files.saveConfig({ ...await files.loadConfig(), name: `from-yaml-${mode.toString(8)}` });
      const made = await stat(files.configPath);
      expect({ uid: made.uid, gid: made.gid, mode: made.mode & 0o777 }).toEqual({ uid, gid: group, mode });
      expect((await files.loadConfig()).name).toBe(`from-yaml-${mode.toString(8)}`);
    }
  });

  it('lets its owner write a config.json made beside a read-only config.yaml, so the saves after it can', async () => {
    const files = new DkgHomeFiles();
    for (const [mode, made] of [[0o400, 0o600], [0o440, 0o640]] as const) {
      await rm(files.configPath, { force: true });
      await rm(files.configYamlPath, { force: true });
      await writeFile(files.configYamlPath, 'nodeRole: core\n');
      await chmod(files.configYamlPath, mode);
      await files.saveConfig({ ...await files.loadConfig(), name: 'first' });
      expect((await stat(files.configPath)).mode & 0o777).toBe(made);
      // The next save replaces config.json.
      await files.saveConfig({ ...await files.loadConfig(), name: 'second' });
      expect((await files.loadConfig()).name).toBe('second');
    }
  });

  it('keeps the permissions of a config.json that is there', async () => {
    const files = new DkgHomeFiles();
    await writeFile(files.configYamlPath, 'nodeRole: core\n');
    await chmod(files.configYamlPath, 0o600);
    await writeFile(files.configPath, '{}\n');
    await chmod(files.configPath, 0o644);
    await files.saveConfig({ ...await files.loadConfig(), name: 'kept' });
    expect((await stat(files.configPath)).mode & 0o777).toBe(0o644);
    expect((await files.loadConfig()).name).toBe('kept');
  });
});

describe('localAgentIntegrations config round-trip', () => {
  const origHome = process.env.DKG_HOME;
  let tempDir = '';

  beforeEach(async () => {
    tempDir = join(tmpdir(), `dkg-local-agents-${randomBytes(4).toString('hex')}`);
    await mkdir(tempDir, { recursive: true });
    process.env.DKG_HOME = tempDir;
  });

  afterEach(async () => {
    if (origHome === undefined) delete process.env.DKG_HOME;
    else process.env.DKG_HOME = origHome;
    if (tempDir) await rm(tempDir, { recursive: true, force: true });
  });

  it('keeps symmetric control-file operations bound to one immutable home', async () => {
    const files = new DkgHomeFiles();
    const otherHome = join(tempDir, 'other-home');
    await mkdir(otherHome);
    process.env.DKG_HOME = otherHome;
    expect(Object.isFrozen(files)).toBe(true);
    expect(files.home).toBe(tempDir);
    expect(files.tokenPath).toBe(dkgAuthTokenPath(tempDir));
    await writePid(222);
    await writeApiPort(9444);
    await files.writePid(111);
    await files.writeApiPort(9333);
    await files.saveConfig({ ...await files.loadConfig(), name: 'home-a' });
    expect(files.configExists()).toBe(true);
    expect((await files.loadConfig()).name).toBe('home-a');
    expect(files.readConfigSync()).toMatchObject({ name: 'home-a' });
    expect(await files.readPid()).toBe(111);
    expect(await files.readApiPort()).toBe(9333);
    expect(await readPid()).toBe(222);
    expect(await readApiPort()).toBe(9444);
    expect(configExists()).toBe(false);
    await files.removePid();
    await files.removeApiPort();
    expect(await files.readPid()).toBeNull();
    expect(await files.readApiPort()).toBeNull();
    expect(await readPid()).toBe(222);
    expect(await readApiPort()).toBe(9444);
  });

  it('persists the generic local agent integration registry', async () => {
    await saveConfig({
      name: 'test-node',
      apiPort: 9200,
      listenPort: 0,
      nodeRole: 'edge',
      localAgentIntegrations: {
        openclaw: {
          enabled: true,
          transport: {
            kind: 'openclaw-channel',
            gatewayUrl: 'http://gateway.local:3030',
          },
          manifest: {
            packageName: '@dkg/openclaw-adapter',
            version: '2026.4.12',
          },
          runtime: {
            status: 'ready',
          },
        },
      },
    });

    const loaded = await loadConfig();
    expect(loaded.localAgentIntegrations?.openclaw?.transport?.gatewayUrl).toBe('http://gateway.local:3030');
    expect(loaded.localAgentIntegrations?.openclaw?.manifest?.version).toBe('2026.4.12');
    expect(loaded.localAgentIntegrations?.openclaw?.runtime?.status).toBe('ready');
  });

  it('surfaces malformed config.json instead of falling back to stale YAML', async () => {
    await writeFile(join(tempDir, 'config.json'), '{ not valid json', 'utf8');
    await writeFile(join(tempDir, 'config.yaml'), 'name: stale-yaml\napiPort: 9317\n', 'utf8');

    await expect(loadConfig()).rejects.toThrow(SyntaxError);
  });

  it('surfaces malformed config.yaml instead of falling back to defaults', async () => {
    await writeFile(join(tempDir, 'config.yaml'), 'name: [unterminated\napiPort: 9317\n', 'utf8');

    let thrown: unknown;
    try {
      await loadConfig();
    } catch (err) {
      thrown = err;
    }

    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as Error).name).toBe('YAMLException');
  });

  it('treats yaml-only homes as initialized configs', async () => {
    await writeFile(join(tempDir, 'config.yaml'), 'name: yaml-only\napiPort: 9317\n', 'utf8');

    expect(configExists()).toBe(true);
  });

  it('reads nodeRole from yaml-only config for sync daemon entrypoint routing', async () => {
    await writeFile(join(tempDir, 'config.yaml'), 'name: yaml-core\nnodeRole: core\n', 'utf8');

    expect(readNodeRoleFromConfigSync()).toBe('core');
  });

  it('keeps config.json precedence for sync nodeRole reads', async () => {
    await writeFile(join(tempDir, 'config.json'), JSON.stringify({ nodeRole: 'edge' }), 'utf8');
    await writeFile(join(tempDir, 'config.yaml'), 'nodeRole: core\n', 'utf8');

    expect(readNodeRoleFromConfigSync()).toBe('edge');
  });

  it('round-trips networkConfig through saveConfig/loadConfig (network selector)', async () => {
    await saveConfig({
      name: 'test-node',
      networkConfig: 'mainnet-base',
      apiPort: 9200,
      listenPort: 0,
      nodeRole: 'core',
    });

    const loaded = await loadConfig();
    expect(loaded.networkConfig).toBe('mainnet-base');
    expect(resolveNetworkConfigName(loaded)).toBe('mainnet-base');
  });

  it('round-trips a bounded RFC-64 canary and advances it only after a restart edit', async () => {
    const contextGraphId = 'restart-stable-rollout-cg';
    await saveConfig({
      name: 'test-node',
      apiPort: 9200,
      listenPort: 0,
      nodeRole: 'edge',
      rfc64Catalog: {
        rollout: {
          killSwitch: false,
          defaultMode: 'legacy',
          contextGraphModes: { [contextGraphId]: 'shadow' },
        },
      },
    });

    const loaded = await loadConfig();
    expect(loaded.rfc64Catalog?.rollout).toEqual({
      killSwitch: false,
      defaultMode: 'legacy',
      contextGraphModes: { [contextGraphId]: 'shadow' },
    });
    expect(resolveRfc64CatalogActivations(loaded, {
      networkId: 'otp:20430',
      evmChainId: '20430',
    }).catalog.rollout).toEqual({
      killSwitch: false,
      defaultMode: 'legacy',
      contextGraphModes: { [contextGraphId]: 'shadow' },
    });

    await saveConfig({
      ...loaded,
      rfc64Catalog: {
        ...loaded.rfc64Catalog,
        rollout: {
          ...loaded.rfc64Catalog?.rollout,
          contextGraphModes: { [contextGraphId]: 'catalog' },
        },
      },
    });
    const restarted = await loadConfig();
    expect(resolveRfc64CatalogActivations(restarted, {
      networkId: 'otp:20430',
      evmChainId: '20430',
    }).catalog.rollout).toEqual({
      killSwitch: false,
      defaultMode: 'legacy',
      contextGraphModes: { [contextGraphId]: 'catalog' },
    });
  });

  it('infers legacy network selection from a known chainId', () => {
    expect(resolveNetworkConfigName({ chain: { chainId: 'base:84532' } })).toBe('testnet');
    expect(resolveNetworkConfigName({ chain: { chainId: ' BASE:8453 ' } })).toBe('mainnet-base');
    expect(resolveNetworkConfigName({ chain: { chainId: 'gnosis:100' } })).toBe('mainnet-gnosis');
    expect(resolveNetworkConfigName({ chain: { chainId: 'neuroweb:2043' } })).toBe('mainnet-neuroweb');
  });

  it('derives legacy inference from the supplied bundled-network registry', () => {
    expect(inferNetworkConfigNameFromChainId('fixture:42', {
      'fixture-network': {
        chain: {
          type: 'evm',
          chainId: 'fixture:42',
          rpcUrl: 'https://fixture.invalid',
          hubAddress: '0x0000000000000000000000000000000000000042',
        },
      },
    })).toBe('fixture-network');
  });

  it('uses the same bundled registry for load-by-name and chain inference', async () => {
    for (const name of ['testnet', 'mainnet-base', 'mainnet-gnosis'] as const) {
      const network = await loadNetworkConfig(name);
      expect(network).not.toBeNull();
      expect(inferNetworkConfigNameFromChainId(network?.chain?.chainId)).toBe(name);
    }
  });

  it('lists every bundled overlay, including networks omitted from setup menus', () => {
    expect(listBundledNetworkConfigNames()).toEqual([
      'mainnet-base',
      'mainnet-gnosis',
      'mainnet-neuroweb',
      'testnet',
    ]);
  });

  it('loads a legacy chain-only config through one resolved-network boundary', async () => {
    const resolved = await loadResolvedNetworkConfig({ chain: { chainId: 'neuroweb:2043' } });

    expect(resolved.name).toBe('mainnet-neuroweb');
    expect(resolved.network?.chain?.chainId).toBe('neuroweb:2043');
  });

  it('refuses to infer an ambiguous chain shared by two overlays', () => {
    const chain = {
      type: 'evm' as const,
      chainId: 'fixture:42',
      rpcUrl: 'https://fixture.invalid',
      hubAddress: '0x0000000000000000000000000000000000000042',
    };
    expect(inferNetworkConfigNameFromChainId('fixture:42', {
      first: { chain },
      second: { chain },
    })).toBeUndefined();
  });

  it('keeps explicit networkConfig authoritative over chain inference', () => {
    expect(resolveNetworkConfigName({
      networkConfig: 'mainnet-base',
      chain: { chainId: 'gnosis:100' },
    })).toBe('mainnet-base');
  });

  it('infers from chain when networkConfig is blank', () => {
    expect(resolveNetworkConfigName({
      networkConfig: '   ',
      chain: { chainId: 'gnosis:100' },
    })).toBe('mainnet-gnosis');
  });

  it('falls back to project default network without a known legacy chain', () => {
    expect(resolveNetworkConfigName({})).toBe('testnet');
    expect(resolveNetworkConfigName({ networkConfig: '   ' })).toBe('testnet');
    expect(resolveNetworkConfigName({ chain: { chainId: 'evm:31337' } })).toBe('testnet');
  });

  it('keeps unknown legacy chains distinguishable from the project fallback', () => {
    expect(resolveKnownNetworkConfigName({})).toBeUndefined();
    expect(resolveKnownNetworkConfigName({ chain: { chainId: 'evm:31337' } })).toBeUndefined();
    expect(resolveKnownNetworkConfigName({ chain: { chainId: 'gnosis:100' } })).toBe('mainnet-gnosis');
  });

  it('round-trips relayServerCapacity through saveConfig/loadConfig (operator override)', async () => {
    // PR #524 review (branarakic): the README documents
    // `relayServerCapacity` as a `config.json` knob, so the CLI
    // schema must actually persist + restore it. This guards
    // against regressions where the field gets dropped from the
    // DkgConfig type or stripped on serialization.
    await saveConfig({
      name: 'test-node',
      apiPort: 9200,
      listenPort: 0,
      nodeRole: 'core',
      enableRelayServer: false,
      relayServerCapacity: 2048,
    });

    const loaded = await loadConfig();
    expect(loaded.nodeRole).toBe('core');
    expect(loaded.enableRelayServer).toBe(false);
    expect(loaded.relayServerCapacity).toBe(2048);
  });

  it('round-trips explicitly trusted core authority index sources', async () => {
    const authorityIndex = {
      mode: 'core-snapshot' as const,
      trustedCorePeers: ['/dns4/core.example.com/tcp/9090/p2p/12D3KooWSmU3owJvB9sFw8uApDgKrv2VBMecsGGvgAc4Gq6hB57M'],
      maxTailBlocks: 2_000,
      cacheEpoch: 1,
    };
    await saveConfig({
      name: 'snapshot-edge',
      apiPort: 9200,
      listenPort: 0,
      nodeRole: 'edge',
      authorityIndex,
    });

    expect((await loadConfig()).authorityIndex).toEqual(authorityIndex);
  });

  it.each(['json', 'yaml'])('rejects misplaced core.authorityIndex in persisted %s config', async (format) => {
    const content = format === 'json'
      ? JSON.stringify({ core: { authorityIndex: { mode: 'core-snapshot' } } })
      : 'core:\n  authorityIndex:\n    mode: core-snapshot\n';
    await writeFile(join(tempDir, `config.${format}`), content, 'utf8');
    await expect(loadConfig()).rejects.toThrow(
      'core.authorityIndex is not supported. Move authorityIndex to the top level',
    );
  });

  it('keeps authority index snapshot trust absent for existing configs', async () => {
    await saveConfig({
      name: 'existing-edge',
      apiPort: 9200,
      listenPort: 0,
      nodeRole: 'edge',
      relayPeers: ['/dns4/relay.example.com/tcp/9090/p2p/12D3KooWSmU3owJvB9sFw8uApDgKrv2VBMecsGGvgAc4Gq6hB57M'],
    });

    expect((await loadConfig()).authorityIndex).toBeUndefined();
  });

  it('round-trips relayReservationCount through saveConfig/loadConfig (operator override)', async () => {
    // PR3 multi-reservation tuning: same contract as
    // relayServerCapacity above — operators should be able to
    // override the default 3-reservation count from config.json.
    // This guards against the field getting dropped from the
    // DkgConfig schema or stripped on serialization.
    await saveConfig({
      name: 'test-node',
      apiPort: 9200,
      listenPort: 0,
      nodeRole: 'edge',
      relayPeers: ['/dns4/relay.example.com/tcp/4001/p2p/12D3KooWFakeRelayPeerIdForTest'],
      relayReservationCount: 5,
    });

    const loaded = await loadConfig();
    expect(loaded.nodeRole).toBe('edge');
    expect(loaded.relayReservationCount).toBe(5);
  });

  it('round-trips syncAgentsMeta=false through saveConfig/loadConfig (edge store-load optimization)', async () => {
    await saveConfig({
      name: 'test-node',
      apiPort: 9200,
      listenPort: 0,
      nodeRole: 'edge',
      syncAgentsMeta: false,
    });

    const loaded = await loadConfig();
    expect(loaded.nodeRole).toBe('edge');
    expect(loaded.syncAgentsMeta).toBe(false);
  });

  it('round-trips the automatic system Context Graph sync override', async () => {
    await saveConfig({
      name: 'test-node',
      apiPort: 9200,
      listenPort: 0,
      nodeRole: 'edge',
      syncSystemContextGraphsOnConnect: true,
    });

    const loaded = await loadConfig();
    expect(loaded.syncSystemContextGraphsOnConnect).toBe(true);
  });

  it('round-trips the on-demand agents phonebook kill switch', async () => {
    await saveConfig({
      name: 'test-node',
      apiPort: 9200,
      listenPort: 0,
      nodeRole: 'edge',
      onDemandAgentsPhonebook: false,
    });

    const loaded = await loadConfig();
    expect(loaded.onDemandAgentsPhonebook).toBe(false);
  });

  it('round-trips sync snapshot limits and Context Graph priorities', async () => {
    await saveConfig({
      name: 'test-node',
      apiPort: 9200,
      listenPort: 0,
      nodeRole: 'edge',
      syncResponderSnapshotLimits: {
        global: { rows: 500_000, bytesEstimate: 268_435_456 },
        local: { rows: 150_000, bytesEstimate: 67_108_864 },
      },
      syncContextGraphPriorities: {
        'realtime-operations': 100,
        'default-workload': 0,
        'bulk-archive': -20,
      },
    });

    const loaded = await loadConfig();
    expect(loaded.syncResponderSnapshotLimits).toEqual({
      global: { rows: 500_000, bytesEstimate: 268_435_456 },
      local: { rows: 150_000, bytesEstimate: 67_108_864 },
    });
    expect(loaded.syncContextGraphPriorities).toEqual({
      'realtime-operations': 100,
      'default-workload': 0,
      'bulk-archive': -20,
    });
  });

  it('round-trips logging.kaPublishLifecycleDebug through saveConfig/loadConfig', async () => {
    await saveConfig({
      name: 'test-node',
      apiPort: 9200,
      listenPort: 0,
      nodeRole: 'edge',
      logging: { kaPublishLifecycleDebug: true },
    });

    const loaded = await loadConfig();
    expect(loaded.logging?.kaPublishLifecycleDebug).toBe(true);
  });

  it('omits relayReservationCount when not set (so DKGNode.start() applies the default)', async () => {
    await saveConfig({
      name: 'test-node',
      apiPort: 9200,
      listenPort: 0,
      nodeRole: 'edge',
      relayPeers: ['/dns4/relay.example.com/tcp/4001/p2p/12D3KooWFakeRelayPeerIdForTest'],
    });

    const loaded = await loadConfig();
    expect(loaded.relayReservationCount).toBeUndefined();
  });

  it('omits relayServerCapacity when not set (so DKGNode.start() applies the default)', async () => {
    await saveConfig({
      name: 'test-node',
      apiPort: 9200,
      listenPort: 0,
      nodeRole: 'core',
    });

    const loaded = await loadConfig();
    expect(loaded.nodeRole).toBe('core');
    expect(loaded.relayServerCapacity).toBeUndefined();
  });

  it('round-trips the network.* libp2p tunables through saveConfig/loadConfig', async () => {
    // PR feat/chain-network-libp2p-tunables: the small-network knobs
    // are documented as `config.json` keys, so the CLI schema must
    // persist + restore them. This guards against regressions where
    // any field gets dropped from the DkgConfig type or stripped on
    // serialization.
    await saveConfig({
      name: 'test-node',
      apiPort: 9200,
      listenPort: 0,
      nodeRole: 'edge',
      network: {
        peerStoreMaxAddressAgeMs: 24 * 3_600_000,
        peerStoreMaxPeerAgeMs: 7 * 24 * 3_600_000,
        dhtQuerySelfIntervalMs: 60_000,
      },
    });

    const loaded = await loadConfig();
    expect(loaded.network?.peerStoreMaxAddressAgeMs).toBe(24 * 3_600_000);
    expect(loaded.network?.peerStoreMaxPeerAgeMs).toBe(7 * 24 * 3_600_000);
    expect(loaded.network?.dhtQuerySelfIntervalMs).toBe(60_000);
  });

  it('omits the network block entirely when not set (upstream libp2p defaults apply)', async () => {
    await saveConfig({
      name: 'test-node',
      apiPort: 9200,
      listenPort: 0,
      nodeRole: 'edge',
    });

    const loaded = await loadConfig();
    expect(loaded.network).toBeUndefined();
  });
});

describe('resolveAutoUpdateSource', () => {
  it('resolves local source independently of auto-update enabled state', () => {
    expect(resolveAutoUpdateSource(
      { autoUpdate: { enabled: false, source: 'npm' } },
      { autoUpdate: { enabled: true, source: 'git' } as any },
    )).toBe('npm');
  });

  it('falls back to the network source when local config disables polling without a source override', () => {
    expect(resolveAutoUpdateSource(
      { autoUpdate: { enabled: false } },
      { autoUpdate: { enabled: false, source: 'npm' } as any },
    )).toBe('npm');
  });

  it('returns undefined when neither source supplies an install-mode override', () => {
    expect(resolveAutoUpdateSource(
      { autoUpdate: { enabled: false } },
      { autoUpdate: { enabled: false } as any },
    )).toBeUndefined();
  });
});

describe('resolveUpdatePreferences', () => {
  it('preserves disabled local update policy and local precedence', () => {
    expect(resolveUpdatePreferences(
      {
        autoUpdate: {
          enabled: false,
          source: 'npm',
          allowPrerelease: false,
          channel: 'mainnet',
        },
      },
      {
        autoUpdate: {
          enabled: true,
          repo: 'owner/dkg',
          branch: 'main',
          checkIntervalMinutes: 30,
          source: 'git',
          allowPrerelease: true,
          channel: 'testnet',
        },
      },
    )).toEqual({
      source: 'npm',
      allowPrerelease: false,
      channel: 'mainnet',
    });
  });

  it('inherits network source, channel, and prerelease policy field by field', () => {
    expect(resolveUpdatePreferences(
      { autoUpdate: { enabled: false } },
      {
        autoUpdate: {
          enabled: false,
          repo: 'owner/dkg',
          branch: 'main',
          checkIntervalMinutes: 30,
          source: 'git',
          allowPrerelease: false,
          channel: 'mainnet',
        },
      },
    )).toEqual({
      source: 'git',
      allowPrerelease: false,
      channel: 'mainnet',
    });
  });

  it('defaults prerelease policy when neither layer supplies preferences', () => {
    expect(resolveUpdatePreferences(undefined, undefined)).toEqual({
      allowPrerelease: true,
    });
  });

  it('is the preference model consumed by automatic polling', () => {
    const config = {
      autoUpdate: {
        enabled: true,
        source: 'npm' as const,
        allowPrerelease: false,
      },
    };
    const network = {
      autoUpdate: {
        enabled: true,
        repo: 'owner/dkg',
        branch: 'main',
        checkIntervalMinutes: 30,
        source: 'git' as const,
        allowPrerelease: true,
        channel: 'mainnet',
      },
    };

    expect(resolveAutoUpdateConfig(config, network)).toMatchObject(
      resolveUpdatePreferences(config, network),
    );
  });
});

describe('resolveAutoUpdateConfig', () => {
  it('inherits network-level tag-signature verification for git auto-update polling', () => {
    const resolved = resolveAutoUpdateConfig(
      {
        autoUpdate: {
          enabled: true,
          source: 'git',
        },
      },
      {
        autoUpdate: {
          enabled: true,
          repo: 'owner/repo',
          branch: 'main',
          checkIntervalMinutes: 30,
          verifyTagSignature: true,
          source: 'git',
        },
      },
    );

    expect(resolved?.verifyTagSignature).toBe(true);
  });

  it('plumbs a local updateJitterMinutes through to the resolved config', () => {
    const resolved = resolveAutoUpdateConfig(
      { autoUpdate: { enabled: true, source: 'git', updateJitterMinutes: 10 } },
      { autoUpdate: { enabled: true, repo: 'owner/repo', branch: 'main', checkIntervalMinutes: 30, source: 'git' } },
    );
    expect(resolved?.updateJitterMinutes).toBe(10);
  });

  it('inherits a network-level updateJitterMinutes default when local is unset', () => {
    const resolved = resolveAutoUpdateConfig(
      { autoUpdate: { enabled: true, source: 'git' } },
      { autoUpdate: { enabled: true, repo: 'owner/repo', branch: 'main', checkIntervalMinutes: 30, updateJitterMinutes: 45, source: 'git' } },
    );
    expect(resolved?.updateJitterMinutes).toBe(45);
  });

  it('prefers the local updateJitterMinutes over the network default (including 0 = disable)', () => {
    const resolved = resolveAutoUpdateConfig(
      { autoUpdate: { enabled: true, source: 'git', updateJitterMinutes: 0 } },
      { autoUpdate: { enabled: true, repo: 'owner/repo', branch: 'main', checkIntervalMinutes: 30, updateJitterMinutes: 45, source: 'git' } },
    );
    expect(resolved?.updateJitterMinutes).toBe(0);
  });

  it('omits updateJitterMinutes from the resolved config when neither layer sets it', () => {
    const resolved = resolveAutoUpdateConfig(
      { autoUpdate: { enabled: true, source: 'git' } },
      { autoUpdate: { enabled: true, repo: 'owner/repo', branch: 'main', checkIntervalMinutes: 30, source: 'git' } },
    );
    expect(resolved).not.toHaveProperty('updateJitterMinutes');
  });

  it('preserves a local false tag-signature override over network defaults', () => {
    const resolved = resolveAutoUpdateConfig(
      {
        autoUpdate: {
          enabled: true,
          source: 'git',
          verifyTagSignature: false,
        },
      },
      {
        autoUpdate: {
          enabled: true,
          repo: 'owner/repo',
          branch: 'main',
          checkIntervalMinutes: 30,
          verifyTagSignature: true,
          source: 'git',
        },
      },
    );

    expect(resolved?.verifyTagSignature).toBe(false);
  });

  it('parses legacy string false tag-signature values at the config boundary', () => {
    const resolved = resolveAutoUpdateConfig(
      {
        autoUpdate: {
          enabled: true,
          source: 'git',
          verifyTagSignature: 'false',
        } as any,
      },
      {
        autoUpdate: {
          enabled: true,
          repo: 'owner/repo',
          branch: 'main',
          checkIntervalMinutes: 30,
          verifyTagSignature: true,
          source: 'git',
        },
      },
    );

    expect(resolved?.verifyTagSignature).toBe(false);
  });

  it('parses legacy string true tag-signature values at the config boundary', () => {
    const resolved = resolveAutoUpdateConfig(
      {
        autoUpdate: {
          enabled: true,
          source: 'git',
          verifyTagSignature: 'true',
        } as any,
      },
      {
        autoUpdate: {
          enabled: true,
          repo: 'owner/repo',
          branch: 'main',
          checkIntervalMinutes: 30,
          verifyTagSignature: false,
          source: 'git',
        },
      },
    );

    expect(resolved?.verifyTagSignature).toBe(true);
  });

  it('treats null tag-signature values as unset so network defaults still apply', () => {
    const resolved = resolveAutoUpdateConfig(
      {
        autoUpdate: {
          enabled: true,
          source: 'git',
          verifyTagSignature: null,
        } as any,
      },
      {
        autoUpdate: {
          enabled: true,
          repo: 'owner/repo',
          branch: 'main',
          checkIntervalMinutes: 30,
          verifyTagSignature: true,
          source: 'git',
        },
      },
    );

    expect(resolved?.verifyTagSignature).toBe(true);
  });

  it('rejects invalid tag-signature values instead of disabling verification', () => {
    expect(() => resolveAutoUpdateConfig(
      {
        autoUpdate: {
          enabled: true,
          source: 'git',
          verifyTagSignature: 'maybe',
        } as any,
      },
      {
        autoUpdate: {
          enabled: true,
          repo: 'owner/repo',
          branch: 'main',
          checkIntervalMinutes: 30,
          verifyTagSignature: true,
          source: 'git',
        },
      },
    )).toThrow(/verifyTagSignature must be a boolean/);
  });
});

describe('resolveChainConfig (field-level merge)', () => {
  const fullNetworkChain = {
    type: 'evm' as const,
    rpcUrl: 'https://network.example/rpc',
    rpcUrls: ['https://network-backup-1.example/rpc', 'https://network-backup-2.example/rpc'],
    hubAddress: '0xNETWORKHUB000000000000000000000000000000',
    chainId: 'base:84532',
  };

  it('returns undefined when neither config nor network supplies a chain block', () => {
    expect(resolveChainConfig({}, null)).toBeUndefined();
    expect(resolveChainConfig({}, { chain: undefined })).toBeUndefined();
    expect(resolveChainConfig(null, null)).toBeUndefined();
  });

  it('falls back to the network chain when config has no override', () => {
    const merged = resolveChainConfig({}, { chain: fullNetworkChain });
    expect(merged).toEqual({
      type: 'evm',
      rpcUrl: fullNetworkChain.rpcUrl,
      rpcUrls: fullNetworkChain.rpcUrls,
      hubAddress: fullNetworkChain.hubAddress,
      chainId: fullNetworkChain.chainId,
    });
  });

  it('normalizes receipt timeout with network fallback and operator precedence', () => {
    expect(resolveChainConfig({}, {
      chain: { ...fullNetworkChain, receiptTimeoutMs: 120_000.9 },
    })?.receiptTimeoutMs).toBe(120_000);
    expect(resolveChainConfig({ chain: { receiptTimeoutMs: 300_000.8 } }, {
      chain: { ...fullNetworkChain, receiptTimeoutMs: 120_000 },
    })?.receiptTimeoutMs).toBe(300_000);
  });

  it('validates finality confirmations with network fallback and operator precedence', () => {
    expect(resolveChainConfig({}, {
      chain: { ...fullNetworkChain, finalityConfirmations: 5 },
    })?.finalityConfirmations).toBe(5);
    expect(resolveChainConfig({ chain: { finalityConfirmations: 1 } }, {
      chain: { ...fullNetworkChain, finalityConfirmations: 5 },
    })?.finalityConfirmations).toBe(1);

    for (const finalityConfirmations of [null, 0, -1, 1.5, Number.NaN]) {
      expect(() => resolveChainConfig({
        chain: { finalityConfirmations: finalityConfirmations as any },
      }, { chain: fullNetworkChain })).toThrow(
        /finalityConfirmations must be an integer >= 1/,
      );
    }
  });

  it('validates chain.indexTickMs as a positive integer with network fallback and operator precedence', () => {
    expect(resolveChainConfig({}, { chain: fullNetworkChain })?.indexTickMs).toBeUndefined();
    expect(resolveChainConfig({}, {
      chain: { ...fullNetworkChain, indexTickMs: 12_000 },
    })?.indexTickMs).toBe(12_000);
    expect(resolveChainConfig({ chain: { indexTickMs: 3_000 } }, {
      chain: { ...fullNetworkChain, indexTickMs: 12_000 },
    })?.indexTickMs).toBe(3_000);

    for (const indexTickMs of [null, 0, -1, 1.5, Number.NaN, '6000']) {
      expect(() => resolveChainConfig({
        chain: { indexTickMs: indexTickMs as any },
      }, { chain: fullNetworkChain })).toThrow(
        /chain\.indexTickMs must be a positive integer/,
      );
    }
  });

  it('resolves bounded authority reads only from an explicit boolean, with operator precedence', () => {
    expect(resolveChainConfig({}, { chain: fullNetworkChain })?.boundedAuthorityReads).toBeUndefined();
    expect(resolveChainConfig({}, {
      chain: { ...fullNetworkChain, boundedAuthorityReads: true },
    })?.boundedAuthorityReads).toBe(true);
    expect(resolveChainConfig({ chain: { boundedAuthorityReads: false } }, {
      chain: { ...fullNetworkChain, boundedAuthorityReads: true },
    })?.boundedAuthorityReads).toBe(false);

    for (const invalid of [null, 'true', 1, {}, []]) {
      expect(() => resolveChainConfig({
        chain: { boundedAuthorityReads: invalid as never },
      }, { chain: fullNetworkChain })).toThrow(/chain\.boundedAuthorityReads must be a boolean/);
    }
  });

  it.each([
    'authorityReadTimeoutMs',
    'authorityColdResolutionTimeoutMs',
  ] as const)('validates chain.%s as a positive integer with network fallback and operator precedence', (key) => {
    expect(resolveChainConfig({}, { chain: fullNetworkChain })?.[key]).toBeUndefined();
    expect(resolveChainConfig({}, {
      chain: { ...fullNetworkChain, [key]: 12_000 },
    })?.[key]).toBe(12_000);
    expect(resolveChainConfig({ chain: { [key]: 3_000 } }, {
      chain: { ...fullNetworkChain, [key]: 12_000 },
    })?.[key]).toBe(3_000);

    for (const value of [null, 0, -1, 1.5, Number.NaN, '2500']) {
      expect(() => resolveChainConfig({
        chain: { [key]: value as any },
      }, { chain: fullNetworkChain })).toThrow(
        new RegExp(`chain\\.${key} must be a positive integer`),
      );
    }
  });

  it('rejects non-finite and sub-minimum receipt timeouts', () => {
    for (const receiptTimeoutMs of [Number.NaN, Number.POSITIVE_INFINITY, 999]) {
      expect(() => resolveChainConfig({ chain: { receiptTimeoutMs } }, { chain: fullNetworkChain }))
        .toThrow(/receiptTimeoutMs must be a finite number >= 1000/);
    }
  });

  it('rejects an explicit null receipt timeout instead of using a fallback', () => {
    const config = { chain: { receiptTimeoutMs: null as any } };

    expect(() => resolveChainConfig(config, null))
      .toThrow(/receiptTimeoutMs must be a finite number >= 1000/);
    expect(() => resolveChainConfig(config, {
      chain: { ...fullNetworkChain, receiptTimeoutMs: 120_000 },
    })).toThrow(/receiptTimeoutMs must be a finite number >= 1000/);
  });

  it('threads the shipped network rpcUrls defaults through to the failover engine (real overlays)', async () => {
    const { _resetNetworkConfigCache } = await import('../src/config.js');
    const overlays = [
      {
        name: 'mainnet-base',
        primary: 'https://mainnet.base.org',
        // The second one serves logs of any age, which browser wallets don't read.
        backups: ['https://base-rpc.publicnode.com', 'https://base.gateway.tenderly.co'],
        wallet: ['https://mainnet.base.org', 'https://base-rpc.publicnode.com', 'https://base.drpc.org'],
      },
      { name: 'mainnet-gnosis', primary: 'https://rpc.gnosischain.com', backups: ['https://gnosis-rpc.publicnode.com', 'https://gnosis.drpc.org'] },
      { name: 'testnet', primary: 'https://sepolia.base.org', backups: ['https://base-sepolia-rpc.publicnode.com', 'https://base-testnet.api.pocket.network'] },
    ];
    for (const { name, primary, backups, wallet = [primary, ...backups] } of overlays) {
      _resetNetworkConfigCache();
      const network = await loadNetworkConfig(name);
      const merged = resolveChainConfig({}, network);
      // Primary endpoint is unchanged (backwards compatible); backups are
      // inherited so the adapter builds a multi-RPC FallbackProvider.
      expect(merged?.rpcUrl).toBe(primary);
      expect(merged?.rpcUrls).toEqual(backups);
      expect(merged?.walletRpcUrls).toEqual(wallet);
    }
  });

  describe('a backup list that an earlier `dkg init` saved', () => {
    // What init wrote into config.json when these were the networks' lists.
    const BASE = ['https://base-rpc.publicnode.com', 'https://base.drpc.org'];
    const BASE_SEPOLIA = ['https://base-sepolia-rpc.publicnode.com', 'https://base-sepolia.drpc.org'];
    const BASE_NOW = ['https://base-rpc.publicnode.com', 'https://base.gateway.tenderly.co'];
    const BASE_SEPOLIA_NOW = ['https://base-sepolia-rpc.publicnode.com', 'https://base-testnet.api.pocket.network'];
    const PRIVATE = 'https://private.example/rpc';
    const LOCAL = 'http://127.0.0.1:8545';

    it.each([
      // An exact copy may be one that nobody chose, so the node follows its network.
      ['an exact copy', 'mainnet-base', { rpcUrls: BASE }, BASE_NOW],
      ['an exact copy on the testnet', 'testnet', { rpcUrls: BASE_SEPOLIA }, BASE_SEPOLIA_NOW],
      ['an exact copy beside a private endpoint', 'mainnet-base', { rpcUrl: PRIVATE, rpcUrls: BASE }, BASE_NOW],
      ['an exact copy beside a chain node on the same machine', 'mainnet-base', { rpcUrl: LOCAL, rpcUrls: BASE }, BASE_NOW],
      // Anything else is a choice and stays.
      ['another order', 'mainnet-base', { rpcUrls: [...BASE].reverse() }, [...BASE].reverse()],
      ['one more entry', 'mainnet-base', { rpcUrls: [...BASE, PRIVATE] }, [...BASE, PRIVATE]],
      ['one entry less', 'mainnet-base', { rpcUrls: [BASE[0]!] }, [BASE[0]!]],
      ['no backups at all', 'mainnet-base', { rpcUrls: [] }, []],
      ['the former list of another network', 'mainnet-base', { rpcUrls: BASE_SEPOLIA }, BASE_SEPOLIA],
    ])('%s', async (_case, name, chain: { rpcUrl?: string; rpcUrls: string[] }, expected) => {
      const network = await loadNetworkConfig(name);
      const merged = resolveChainConfig({ chain }, network);

      expect(merged?.rpcUrls).toEqual(expected);
      expect(merged?.rpcUrl).toBe(chain.rpcUrl ?? network?.chain?.rpcUrl);
    });
  });

  it('keeps wallet-public RPCs separate from operator private RPC overrides', () => {
    const merged = resolveChainConfig(
      {
        chain: {
          rpcUrl: 'https://private-rpc.example/v2/SECRETKEY',
          rpcUrls: ['https://private-backup.example/v2/SECRETKEY'],
        },
      },
      {
        chain: {
          ...fullNetworkChain,
          walletRpcUrls: [
            ' https://wallet-public.example/rpc ',
            'https://wallet-public.example/rpc',
          ],
        },
      },
    );

    expect(merged?.rpcUrl).toBe('https://private-rpc.example/v2/SECRETKEY');
    expect(merged?.rpcUrls).toEqual(['https://private-backup.example/v2/SECRETKEY']);
    expect(merged?.walletRpcUrls).toEqual(['https://wallet-public.example/rpc']);
    expect(JSON.stringify(merged?.walletRpcUrls)).not.toContain('SECRETKEY');
  });

  it('a single-RPC overlay (pre-deployment neuroweb) still resolves with NO rpcUrls (back-compat)', async () => {
    const { _resetNetworkConfigCache } = await import('../src/config.js');
    _resetNetworkConfigCache();
    const network = await loadNetworkConfig('mainnet-neuroweb');
    const merged = resolveChainConfig({}, network);
    expect(merged?.rpcUrl).toBe('https://astrosat-parachain-rpc.origin-trail.network');
    expect(merged?.rpcUrls).toBeUndefined();
  });

  it('keeps raw chain merging side-effect-free for pre-deployment network metadata', () => {
    const merged = resolveChainConfig({}, {
      _status: 'pre-deployment: replace PEER_ID_* relay values before enabling Base mainnet',
      networkName: 'DKG V10 Base Mainnet',
      relays: ['/ip4/178.105.87.39/tcp/9090/p2p/PEER_ID_SOLARIS'],
      chain: fullNetworkChain,
    });

    expect(merged?.hubAddress).toBe(fullNetworkChain.hubAddress);
  });

  it('refuses ready chain resolution from a pre-deployment network', () => {
    expect(() => resolveReadyChainConfig({}, {
      _status: 'pre-deployment: replace PEER_ID_* relay values before enabling Base mainnet',
      networkName: 'DKG V10 Base Mainnet',
      relays: ['/ip4/178.105.87.39/tcp/9090/p2p/PEER_ID_SOLARIS'],
      chain: fullNetworkChain,
    })).toThrow(/pre-deployment/);
  });

  it('overrides only the fields the operator set, inheriting the rest from network', () => {
    // Operator wants their private RPC but should inherit hub + chainId.
    const merged = resolveChainConfig(
      { chain: { rpcUrl: 'https://my-private-rpc.example/abc' } },
      { chain: fullNetworkChain },
    );
    expect(merged?.rpcUrl).toBe('https://my-private-rpc.example/abc');
    expect(merged?.rpcUrls).toEqual(fullNetworkChain.rpcUrls);
    expect(merged?.hubAddress).toBe(fullNetworkChain.hubAddress);
    expect(merged?.chainId).toBe(fullNetworkChain.chainId);
    expect(merged?.type).toBe('evm');
  });

  it('does NOT inherit public backups behind a LOCAL (loopback) primary — avoids a cross-chain FallbackProvider', () => {
    // A local Hardhat / devnet primary (loopback) on a real-network overlay
    // must stay single-RPC: ethers rejects a FallbackProvider that spans chains
    // (local 31337 + public Base Sepolia 84532). This is the kafka-plugin /
    // devnet e2e regression the default backups would otherwise cause.
    for (const localUrl of ['http://127.0.0.1:8545', 'http://localhost:9549', 'http://0.0.0.0:8545', 'http://127.0.0.2:8545']) {
      const merged = resolveChainConfig({ chain: { rpcUrl: localUrl } }, { chain: fullNetworkChain });
      expect(merged?.rpcUrl).toBe(localUrl);
      expect(merged?.rpcUrls ?? []).toEqual([]);
    }
  });

  it('does NOT inherit wallet-public RPCs behind a LOCAL or different-chain primary', () => {
    const networkWithWalletRpcs = {
      chain: {
        ...fullNetworkChain,
        walletRpcUrls: ['https://wallet-public.example/rpc'],
      },
    };

    const local = resolveChainConfig(
      { chain: { rpcUrl: 'http://127.0.0.1:8545' } },
      networkWithWalletRpcs,
    );
    expect(local?.rpcUrl).toBe('http://127.0.0.1:8545');
    expect(local?.rpcUrls ?? []).toEqual([]);
    expect(local?.walletRpcUrls).toBeUndefined();

    const differentChain = resolveChainConfig(
      { chain: { rpcUrl: 'http://hardhat:8545', chainId: 'evm:31337' } },
      networkWithWalletRpcs,
    );
    expect(differentChain?.rpcUrl).toBe('http://hardhat:8545');
    expect(differentChain?.rpcUrls ?? []).toEqual([]);
    expect(differentChain?.walletRpcUrls).toBeUndefined();

    const localWithExplicitBackups = resolveChainConfig(
      {
        chain: {
          rpcUrl: 'http://127.0.0.1:8545',
          rpcUrls: ['http://127.0.0.1:8546'],
        },
      },
      networkWithWalletRpcs,
    );
    expect(localWithExplicitBackups?.rpcUrls).toEqual(['http://127.0.0.1:8546']);
    expect(localWithExplicitBackups?.walletRpcUrls).toBeUndefined();

    const differentChainWithExplicitBackups = resolveChainConfig(
      {
        chain: {
          rpcUrl: 'http://hardhat:8545',
          rpcUrls: ['http://hardhat:8546'],
          chainId: 'evm:31337',
        },
      },
      networkWithWalletRpcs,
    );
    expect(differentChainWithExplicitBackups?.rpcUrls).toEqual(['http://hardhat:8546']);
    expect(differentChainWithExplicitBackups?.walletRpcUrls).toBeUndefined();

    const explicit = resolveChainConfig(
      {
        chain: {
          rpcUrl: 'http://hardhat:8545',
          chainId: 'evm:31337',
          walletRpcUrls: [' http://wallet-rpc.local:8545 '],
        },
      },
      networkWithWalletRpcs,
    );
    expect(explicit?.walletRpcUrls).toEqual(['http://wallet-rpc.local:8545']);
  });

  it('an explicit operator rpcUrls still wins even with a loopback primary', () => {
    const merged = resolveChainConfig(
      { chain: { rpcUrl: 'http://127.0.0.1:8545', rpcUrls: ['http://127.0.0.1:8546'] } },
      { chain: fullNetworkChain },
    );
    expect(merged?.rpcUrl).toBe('http://127.0.0.1:8545');
    expect(merged?.rpcUrls).toEqual(['http://127.0.0.1:8546']);
  });

  it('does NOT inherit public backups when the operator pins a DIFFERENT chainId — even on a non-loopback host (#1329 review)', () => {
    // A Docker/LAN devnet primary that overrides chainId to a different chain
    // (e.g. local 31337 on the testnet base:84532 overlay) is NOT loopback, but
    // inheriting the public Base-Sepolia backups would still build a cross-chain
    // FallbackProvider that ethers rejects at init. Suppress on chain-identity
    // mismatch, not only on loopback URLs.
    const merged = resolveChainConfig(
      { chain: { rpcUrl: 'http://hardhat:8545', chainId: 'evm:31337' } },
      { chain: fullNetworkChain },
    );
    expect(merged?.rpcUrl).toBe('http://hardhat:8545');
    expect(merged?.chainId).toBe('evm:31337');
    expect(merged?.rpcUrls ?? []).toEqual([]);
  });

  it('STILL inherits public backups for a non-loopback private RPC on the SAME chain', () => {
    // The intended operator case: a private/custom RPC on the overlay's own
    // chain (chainId omitted, or explicitly equal) keeps the public backups for
    // failover. Only a DIFFERENT chain (loopback or mismatched chainId) suppresses.
    const omittedChainId = resolveChainConfig(
      { chain: { rpcUrl: 'https://my-private-rpc.example/abc' } },
      { chain: fullNetworkChain },
    );
    expect(omittedChainId?.rpcUrls).toEqual(fullNetworkChain.rpcUrls);

    const sameChainId = resolveChainConfig(
      { chain: { rpcUrl: 'https://my-private-rpc.example/abc', chainId: fullNetworkChain.chainId } },
      { chain: fullNetworkChain },
    );
    expect(sameChainId?.rpcUrls).toEqual(fullNetworkChain.rpcUrls);
  });

  it('STILL inherits backups when only chainId differs and the operator did NOT pin an rpcUrl (#1332 review)', () => {
    // A chainId override with NO custom rpcUrl leaves the primary as the network
    // RPC (same chain as the backups) — there is no cross-chain FallbackProvider
    // to avoid, so suppressing the backups would needlessly drop failover. The
    // suppression must trigger only when the operator pins their OWN primary.
    const merged = resolveChainConfig(
      { chain: { chainId: 'evm:31337' } },
      { chain: fullNetworkChain },
    );
    expect(merged?.rpcUrl).toBe(fullNetworkChain.rpcUrl);
    expect(merged?.rpcUrls).toEqual(fullNetworkChain.rpcUrls);
  });

  it('overrides hub independently of rpcUrl (multichain forward-compat)', () => {
    const merged = resolveChainConfig(
      { chain: { hubAddress: '0xOPERATORHUB0000000000000000000000000000' } },
      { chain: fullNetworkChain },
    );
    expect(merged?.hubAddress).toBe('0xOPERATORHUB0000000000000000000000000000');
    expect(merged?.rpcUrl).toBe(fullNetworkChain.rpcUrl);
    expect(merged?.rpcUrls).toEqual(fullNetworkChain.rpcUrls);
    expect(merged?.chainId).toBe(fullNetworkChain.chainId);
  });

  it('merges cgRegistryScanPageSize with operator precedence', () => {
    const inherited = resolveChainConfig(
      {},
      { chain: { ...fullNetworkChain, cgRegistryScanPageSize: 10_000 } },
    );
    expect(inherited?.cgRegistryScanPageSize).toBe(10_000);

    const overridden = resolveChainConfig(
      { chain: { cgRegistryScanPageSize: 4_000 } },
      { chain: { ...fullNetworkChain, cgRegistryScanPageSize: 10_000 } },
    );
    expect(overridden?.cgRegistryScanPageSize).toBe(4_000);
  });

  it('merges and validates the RPC request budget per field', () => {
    const merged = resolveChainConfig(
      { chain: { rpcRequestBudget: { maxRequestsPerSecond: 7, maxQueueSize: 32 } } },
      {
        chain: {
          ...fullNetworkChain,
          rpcRequestBudget: {
            maxRequestsPerSecond: 12,
            foregroundReservePercent: 75,
            burstRequests: 24,
            startupJitterMs: 45_000,
          },
        },
      },
    );
    expect(merged?.rpcRequestBudget).toEqual({
      maxRequestsPerSecond: 7,
      foregroundReservePercent: 75,
      burstRequests: 24,
      maxQueueSize: 32,
      startupJitterMs: 45_000,
    });
    expect(() => resolveChainConfig(
      { chain: { rpcRequestBudget: { foregroundReservePercent: 100 } } },
      { chain: fullNetworkChain },
    )).toThrow(/foregroundReservePercent/);
    expect(() => resolveChainConfig(
      { chain: { rpcRequestBudget: null as never } },
      { chain: fullNetworkChain },
    )).toThrow(/plain object/);
    expect(() => resolveChainConfig(
      { chain: { rpcRequestBudget: { maxRequestsPerSecond: null as never } } },
      { chain: fullNetworkChain },
    )).toThrow(/maxRequestsPerSecond/);
    expect(() => resolveChainConfig(
      {},
      { chain: { ...fullNetworkChain, rpcRequestBudget: null as never } },
    )).toThrow(/plain object/);
  });

  it('merges publisher funding floors with operator precedence', () => {
    const inherited = resolveChainConfig(
      {},
      {
        chain: {
          ...fullNetworkChain,
          minPublisherNativeWei: 123n,
          minPublisherTracWei: 456n,
        },
      },
    );
    expect(inherited?.minPublisherNativeWei).toBe(123n);
    expect(inherited?.minPublisherTracWei).toBe(456n);

    const overridden = resolveChainConfig(
      { chain: { minPublisherNativeWei: 789n } },
      {
        chain: {
          ...fullNetworkChain,
          minPublisherNativeWei: 123n,
          minPublisherTracWei: 456n,
        },
      },
    );
    expect(overridden?.minPublisherNativeWei).toBe(789n);
    expect(overridden?.minPublisherTracWei).toBe(456n);
  });

  it('normalizes and validates an operator transaction fee cap', () => {
    const merged = resolveChainConfig(
      { chain: { maxFeePerGasWei: '100000000' } },
      { chain: fullNetworkChain },
    );
    expect(merged?.maxFeePerGasWei).toBe(100_000_000n);
    expect(() => resolveChainConfig(
      { chain: { maxFeePerGasWei: '0' } },
      { chain: fullNetworkChain },
    )).toThrow(/chain\.maxFeePerGasWei must be greater than zero/);
  });

  it('normalizes persisted (JSON/YAML) funding-floor strings and numbers to bigint', () => {
    // What operators and the network overlay can actually produce: JSON.parse /
    // yaml.load never yield bigints. Strings must survive above 2^53.
    const merged = resolveChainConfig(
      { chain: { minPublisherNativeWei: '2000000000000000000' } },
      { chain: { ...fullNetworkChain, minPublisherTracWei: 456 } },
    );
    expect(merged?.minPublisherNativeWei).toBe(2_000_000_000_000_000_000n);
    expect(merged?.minPublisherTracWei).toBe(456n);

    // Operator string overrides an overlay number.
    const overridden = resolveChainConfig(
      { chain: { minPublisherNativeWei: '789' } },
      { chain: { ...fullNetworkChain, minPublisherNativeWei: 123 } },
    );
    expect(overridden?.minPublisherNativeWei).toBe(789n);
  });

  it('rejects malformed funding-floor values at startup instead of mis-comparing silently', () => {
    const withFloor = (chain: Record<string, unknown>) =>
      resolveChainConfig({ chain: chain as never }, { chain: fullNetworkChain });
    expect(() => withFloor({ minPublisherNativeWei: '0.002' }))
      .toThrow(/chain\.minPublisherNativeWei must be a decimal wei bigint string/);
    expect(() => withFloor({ minPublisherNativeWei: '' }))
      .toThrow(/empty string/);
    expect(() => withFloor({ minPublisherTracWei: -5 }))
      .toThrow(/non-negative/);
    expect(() => withFloor({ minPublisherNativeWei: 1e18 }))
      .toThrow(/MAX_SAFE_INTEGER/);
    expect(() => withFloor({ minPublisherTracWei: 1.5 }))
      .toThrow(/MAX_SAFE_INTEGER/);
  });

  it('dedupes primary + backups while preserving operator priority', () => {
    const merged = resolveChainConfig(
      {
        chain: {
          rpcUrl: 'https://operator.example/rpc',
          rpcUrls: [
            'https://operator.example/rpc',
            ' https://backup-a.example/rpc ',
            'https://backup-b.example/rpc',
            'https://backup-a.example/rpc',
          ],
        },
      },
      { chain: fullNetworkChain },
    );
    expect(merged?.rpcUrl).toBe('https://operator.example/rpc');
    expect(merged?.rpcUrls).toEqual([
      'https://backup-a.example/rpc',
      'https://backup-b.example/rpc',
    ]);
  });

  it('uses operator backup list instead of network backups when set', () => {
    const merged = resolveChainConfig(
      { chain: { rpcUrls: ['https://operator-backup.example/rpc'] } },
      { chain: fullNetworkChain },
    );
    expect(merged?.rpcUrl).toBe(fullNetworkChain.rpcUrl);
    expect(merged?.rpcUrls).toEqual(['https://operator-backup.example/rpc']);
  });

  it('preserves an explicit empty operator backup list instead of inheriting network backups', () => {
    const merged = resolveChainConfig(
      { chain: { rpcUrls: [] } },
      { chain: fullNetworkChain },
    );
    expect(merged?.rpcUrl).toBe(fullNetworkChain.rpcUrl);
    expect(merged?.rpcUrls).toEqual([]);
  });

  it('strips rpcUrls under mock mode along with rpcUrl', () => {
    const merged = resolveChainConfig(
      {
        chain: {
          type: 'mock',
          rpcUrl: 'https://stale-rpc.example',
          rpcUrls: ['https://stale-backup.example'],
          hubAddress: '0xDEADBEEF00000000000000000000000000000000',
        },
      },
      { chain: fullNetworkChain },
    );
    expect(merged?.type).toBe('mock');
    expect(merged?.rpcUrl).toBeUndefined();
    expect(merged?.rpcUrls).toBeUndefined();
  });

  it('merges tokenAddress with operator override precedence', () => {
    const networkTokenAddress = '0xNETWORKTOKEN000000000000000000000000000';
    const operatorTokenAddress = '0xOPERATORTOKEN00000000000000000000000000';

    expect(resolveChainConfig(
      {},
      { chain: { ...fullNetworkChain, tokenAddress: networkTokenAddress } },
    )?.tokenAddress).toBe(networkTokenAddress);

    expect(resolveChainConfig(
      { chain: { tokenAddress: operatorTokenAddress } },
      { chain: { ...fullNetworkChain, tokenAddress: networkTokenAddress } },
    )?.tokenAddress).toBe(operatorTokenAddress);
  });

  it('preserves operator approvalPolicy', () => {
    const operatorApprovalPolicy = {
      mode: 'replenishing' as const,
      targetAllowance: '1000000000000000000',
      refillBelowFraction: 0.5,
    };

    expect(resolveChainConfig(
      { chain: { approvalPolicy: operatorApprovalPolicy } },
      { chain: fullNetworkChain },
    )?.approvalPolicy).toEqual(operatorApprovalPolicy);
  });

  it('keeps approvalPolicy local-only even when network config supplies one', () => {
    const networkApprovalPolicy = {
      mode: 'unlimited' as const,
    };
    const operatorApprovalPolicy = {
      mode: 'replenishing' as const,
      targetAllowance: '1000000000000000000',
    };

    expect(resolveChainConfig(
      {},
      { chain: { ...fullNetworkChain, approvalPolicy: networkApprovalPolicy } as any },
    )?.approvalPolicy).toBeUndefined();

    expect(resolveChainConfig(
      {},
      { chain: { ...fullNetworkChain, approvalPolicy: [] } as any },
    )?.approvalPolicy).toBeUndefined();

    expect(resolveChainConfig(
      { chain: { approvalPolicy: operatorApprovalPolicy } },
      { chain: { ...fullNetworkChain, approvalPolicy: networkApprovalPolicy } as any },
    )?.approvalPolicy).toEqual(operatorApprovalPolicy);
  });

  it('normalizes operator approvalPolicy string shorthand', () => {
    expect(resolveChainConfig(
      { chain: { approvalPolicy: 'unlimited' } },
      { chain: fullNetworkChain },
    )?.approvalPolicy).toEqual({ mode: 'unlimited' });
  });

  it('rejects malformed non-object operator approvalPolicy values', () => {
    expect(() => resolveChainConfig(
      { chain: { approvalPolicy: 'forever' as any } },
      { chain: fullNetworkChain },
    )).toThrow(/chain\.approvalPolicy must be an object or a valid mode string/);

    expect(() => resolveChainConfig(
      { chain: { approvalPolicy: [] as any } },
      { chain: fullNetworkChain },
    )).toThrow(/chain\.approvalPolicy must be an object/);
  });

  it('treats null operator approvalPolicy as unset', () => {
    const merged = resolveChainConfig(
      { chain: { approvalPolicy: null as any } },
      { chain: fullNetworkChain },
    );

    expect(merged?.approvalPolicy).toBeUndefined();
    expect(merged?.rpcUrl).toBe(fullNetworkChain.rpcUrl);
  });

  it('returns a partial block when only config supplies fields (no network)', () => {
    const merged = resolveChainConfig(
      { chain: { rpcUrl: 'https://standalone.example/rpc' } },
      null,
    );
    expect(merged?.rpcUrl).toBe('https://standalone.example/rpc');
    expect(merged?.rpcUrls).toBeUndefined();
    expect(merged?.hubAddress).toBeUndefined();
    expect(merged?.chainId).toBeUndefined();
    // Callers (lifecycle, publisher-runner) MUST guard for the missing
    // hubAddress before passing to the agent.
  });

  it('does NOT inherit EVM fields from network when config opts into mock mode', () => {
    // Critical: a hybrid `{ type: 'mock' }` config that inherits the
    // network's rpcUrl/hubAddress/chainId would have lifecycle.ts wire up
    // a MockChainAdapter (correct), but publisher-runner, the wallet/
    // balance/rpc-health routes, and `dkg set-ask` would see "chain
    // configured" via the inherited fields and start hitting the real
    // network. Mock mode must short-circuit the merge.
    const merged = resolveChainConfig(
      { chain: { type: 'mock', mockIdentityId: '42' } },
      { chain: fullNetworkChain },
    );
    expect(merged?.type).toBe('mock');
    expect(merged?.mockIdentityId).toBe('42');
    expect(merged?.rpcUrl).toBeUndefined();
    expect(merged?.rpcUrls).toBeUndefined();
    expect(merged?.hubAddress).toBeUndefined();
    expect(merged?.chainId).toBeUndefined();
  });

  it('keeps mock-relevant fields (chainId, mockIdentityId) under mock mode', () => {
    // A test fixture that pins a mock chainId (to exercise a specific
    // chain identifier inside MockChainAdapter) must round-trip without
    // network inheritance.
    const merged = resolveChainConfig(
      {
        chain: {
          type: 'mock',
          chainId: 'mock:31337',
          mockIdentityId: '7',
        },
      },
      { chain: fullNetworkChain },
    );
    expect(merged).toEqual({
      type: 'mock',
      chainId: 'mock:31337',
      mockIdentityId: '7',
    });
  });

  it('strips stale rpcUrl/hubAddress from operator config under mock mode', () => {
    // Regression: an operator who flips an existing EVM config to mock
    // without deleting rpcUrl/hubAddress would otherwise leave a hybrid
    // resolved view. Every consumer that gates on `rpcUrl && hubAddress`
    // (publisher-runner, the wallet/balance/rpc-health routes, `dkg set-ask`,
    // and lifecycle's chainConfig forward to DKGAgent) would then open a
    // real ethers.JsonRpcProvider against the operator's stale URL while
    // lifecycle simultaneously wires up MockChainAdapter. resolveChainConfig
    // must drop these fields so that mock mode is fully isolated.
    const merged = resolveChainConfig(
      {
        chain: {
          type: 'mock',
          rpcUrl: 'https://stale-rpc.example',
          hubAddress: '0xDEADBEEF00000000000000000000000000000000',
          chainId: 'mock:31337',
          mockIdentityId: '9',
        },
      },
      { chain: fullNetworkChain },
    );
    expect(merged).toEqual({
      type: 'mock',
      chainId: 'mock:31337',
      mockIdentityId: '9',
    });
    expect(merged?.rpcUrl).toBeUndefined();
    expect(merged?.rpcUrls).toBeUndefined();
    expect(merged?.hubAddress).toBeUndefined();
  });

  it('does not return undefined fields as own keys (clean shape for downstream spread)', () => {
    const merged = resolveChainConfig(
      { chain: { rpcUrl: 'https://only-rpc.example' } },
      null,
    );
    expect(merged).toBeDefined();
    expect(Object.keys(merged ?? {})).toEqual(['type', 'rpcUrl']);
  });
});

describe('resolveApprovalPolicy (YAML/JSON config → runtime ApprovalPolicy)', () => {
  // The chain adapter's runtime API takes a bigint for targetAllowance;
  // YAML / JSON can't carry bigints natively, so the operator-facing config
  // accepts a decimal string. This converter pins down the contract.

  it('returns undefined when the operator omitted the field (chain adapter uses its built-in default)', () => {
    expect(resolveApprovalPolicy(undefined)).toBeUndefined();
  });

  it('passes through per-publish with no extra fields', () => {
    expect(resolveApprovalPolicy({ mode: 'per-publish' })).toEqual({
      mode: 'per-publish',
      targetAllowance: undefined,
      refillBelowFraction: undefined,
    });
  });

  it('defaults mode to per-publish if omitted (operator could supply only fraction overrides for replenishing post-hoc)', () => {
    expect(resolveApprovalPolicy({})).toEqual({
      mode: 'per-publish',
      targetAllowance: undefined,
      refillBelowFraction: undefined,
    });
  });

  it('converts targetAllowance string → bigint for replenishing', () => {
    const out = resolveApprovalPolicy({
      mode: 'replenishing',
      targetAllowance: '1000000000000000000000', // 1000 TRAC
      refillBelowFraction: 0.2,
    });
    expect(out).toEqual({
      mode: 'replenishing',
      targetAllowance: 10n ** 21n,
      refillBelowFraction: 0.2,
    });
  });

  it('accepts unlimited', () => {
    expect(resolveApprovalPolicy({ mode: 'unlimited' })).toEqual({
      mode: 'unlimited',
      targetAllowance: undefined,
      refillBelowFraction: undefined,
    });
  });

  it('throws on unknown mode', () => {
    expect(() => resolveApprovalPolicy({ mode: 'free-for-all' as any })).toThrow(
      /must be one of 'per-publish' \| 'replenishing' \| 'unlimited'/,
    );
  });

  it('throws on unparseable targetAllowance', () => {
    expect(() =>
      resolveApprovalPolicy({
        mode: 'replenishing',
        targetAllowance: 'one thousand TRAC',
      }),
    ).toThrow(/must be a decimal wei-TRAC bigint string/);
  });

  it('throws on negative targetAllowance', () => {
    expect(() =>
      resolveApprovalPolicy({
        mode: 'replenishing',
        targetAllowance: '-1',
      }),
    ).toThrow(/must be non-negative/);
  });

  it('throws on out-of-range refillBelowFraction', () => {
    expect(() =>
      resolveApprovalPolicy({ mode: 'replenishing', refillBelowFraction: 1.5 }),
    ).toThrow(/must be a finite number in \[0, 1\]/);
    expect(() =>
      resolveApprovalPolicy({ mode: 'replenishing', refillBelowFraction: -0.1 }),
    ).toThrow(/must be a finite number in \[0, 1\]/);
    expect(() =>
      resolveApprovalPolicy({
        mode: 'replenishing',
        refillBelowFraction: Number.NaN,
      }),
    ).toThrow(/must be a finite number in \[0, 1\]/);
  });

  it('passes a valid targetAllowanceMultiple through', () => {
    expect(
      resolveApprovalPolicy({ mode: 'replenishing', targetAllowanceMultiple: 50 }),
    ).toEqual({
      mode: 'replenishing',
      targetAllowance: undefined,
      targetAllowanceMultiple: 50,
      refillBelowFraction: undefined,
    });
    // 1 is the tightest legal multiple (ceiling == this publish's cost).
    expect(
      resolveApprovalPolicy({ mode: 'replenishing', targetAllowanceMultiple: 1 })
        ?.targetAllowanceMultiple,
    ).toBe(1);
  });

  it('rejects an out-of-contract targetAllowanceMultiple loudly', () => {
    // Fail fast rather than clamp: a multiple < 1 would put the ceiling under
    // the publish floor on every call, so the adapter's floor clamp would fire
    // every time and `replenishing` would silently behave as `per-publish` —
    // the operator's chosen mode cancelled, visible only on the gas bill.
    // Same convention as `finalityConfirmations` and the two sibling fields.
    for (const bad of [0, -1, 2.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(
        () => resolveApprovalPolicy({ mode: 'replenishing', targetAllowanceMultiple: bad }),
        `expected multiple ${bad} to be rejected`,
      ).toThrow(/targetAllowanceMultiple must be an integer >= 1/);
    }
    expect(() =>
      resolveApprovalPolicy({ mode: 'replenishing', targetAllowanceMultiple: '20' as any }),
    ).toThrow(/targetAllowanceMultiple must be an integer >= 1/);
  });

  it('carries both sizing fields through when the operator set both (adapter applies precedence)', () => {
    // Resolution does not silently drop either field — precedence (absolute
    // `targetAllowance` wins) is `computeApprovalAction`'s job, so the config
    // layer stays a pure translator and the operator's file round-trips.
    expect(
      resolveApprovalPolicy({
        mode: 'replenishing',
        targetAllowance: '1000000000000000000000',
        targetAllowanceMultiple: 5,
      }),
    ).toEqual({
      mode: 'replenishing',
      targetAllowance: 10n ** 21n,
      targetAllowanceMultiple: 5,
      refillBelowFraction: undefined,
    });
  });

  it('warns only when replenishing relies on the changed implicit ceiling', () => {
    const warning = approvalPolicyMigrationWarning({ mode: 'replenishing' });
    expect(warning).toContain('20x the triggering publish cost');
    expect(warning).toContain('legacy flat 1000 TRAC ceiling');
    expect(warning).toContain('targetAllowance explicitly to retain a flat ceiling');
    expect(warning).toContain('targetAllowanceMultiple to keep relative sizing');
    expect(approvalPolicyMigrationWarning({
      mode: 'replenishing',
      refillBelowFraction: 0.25,
    })).toBe(warning);
    expect(approvalPolicyMigrationWarning({
      mode: 'replenishing',
      targetAllowance: '1000000000000000000000',
    })).toBeUndefined();
    expect(approvalPolicyMigrationWarning({
      mode: 'replenishing',
      targetAllowanceMultiple: 20,
    })).toBeUndefined();
    expect(approvalPolicyMigrationWarning({ mode: 'per-publish' })).toBeUndefined();
    expect(approvalPolicyMigrationWarning(undefined)).toBeUndefined();
  });
});

describe('"autoUpdate": true/false in config.json', () => {
  const origHome = process.env.DKG_HOME;
  const origStandalone = daemonState.standaloneCache;
  let tempDir = '';
  // Auto-update is on for the network (as on mainnet and testnet); the node's own config opts out.
  const network = { autoUpdate: { enabled: true, checkIntervalMinutes: 5, channel: 'mainnet' } };

  beforeEach(async () => {
    tempDir = join(tmpdir(), `dkg-config-autoupdate-${randomBytes(4).toString('hex')}`);
    await mkdir(tempDir, { recursive: true });
    process.env.DKG_HOME = tempDir;
  });

  afterEach(async () => {
    daemonState.standaloneCache = origStandalone;
    if (origHome === undefined) delete process.env.DKG_HOME;
    else process.env.DKG_HOME = origHome;
    if (tempDir) await rm(tempDir, { recursive: true, force: true });
  });

  const loadWith = async (autoUpdate: unknown) => {
    const files = new DkgHomeFiles();
    await writeFile(files.configPath, JSON.stringify({ name: 'node', autoUpdate }));
    return files.loadConfig();
  };

  it('loads "autoUpdate": false as { enabled: false }, so auto-update stays off', async () => {
    const config = await loadWith(false);
    expect(config.autoUpdate).toEqual({ enabled: false });
    expect(resolveAutoUpdateConfig(config, network)).toBeNull();
    // The network turns auto-update on for an npm install, so only the node's own config keeps it off.
    daemonState.standaloneCache = true;
    expect(resolveDaemonUpdateMode(config, network as any)).toMatchObject({ mode: 'npm-check-only' });
  });

  it('loads "autoUpdate": true as { enabled: true }', async () => {
    const config = await loadWith(true);
    expect(config.autoUpdate).toEqual({ enabled: true });
    expect(resolveAutoUpdateConfig(config, network)).toMatchObject({ enabled: true, channel: 'mainnet', checkIntervalMinutes: 5 });
  });

  it('leaves the object form as it is', async () => {
    const config = await loadWith({ enabled: false, channel: 'testnet' });
    expect(config.autoUpdate).toEqual({ enabled: false, channel: 'testnet' });
    daemonState.standaloneCache = true;
    expect(resolveDaemonUpdateMode(config, network as any)).toMatchObject({ mode: 'npm-check-only' });
  });
});
