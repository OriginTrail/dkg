/**
 * Managed local Oxigraph server orchestration (Release 2 opt-in path).
 *
 * `store.backend: 'oxigraph-server'` means "run a daemon-managed local
 * Oxigraph server and talk to it over SPARQL HTTP". This module turns that
 * one config value into:
 *
 *   1. a concrete launch plan (binary cache dir, RocksDB location, bind
 *      port, blob directory) — {@link planManagedOxigraph}, pure so it's
 *      unit-tested without spawning anything; and
 *   2. a running, health-checked server plus a `store` config rewritten to
 *      `backend: 'sparql-http'` pointing at it — {@link startManagedOxigraph}.
 *
 * The rewrite is the whole trick: downstream boot code (config validation,
 * the external-store health check, namespace identity tag, chain-reset
 * wipe, and the `sparql-http` adapter itself) already handles external
 * SPARQL backends. By normalising `oxigraph-server` → `sparql-http` in
 * memory before any of that runs, the *only* new code path is spawning the
 * child — everything else is reused unchanged.
 *
 * `managedByDkg: true` is set on the rewritten options so chain-reset wipe
 * uses `DROP ALL` (the local RocksDB is owned end-to-end by this daemon),
 * matching the Blazegraph-Docker provisioner's contract.
 */
import { basename, join } from 'node:path';
import {
  createManagedOxigraphRuntimeStoreConfigV1,
  DEFAULT_SPARQL_HTTP_TIMEOUT_MS,
  type ManagedOxigraphRuntimeStoreConfigV1,
  type TripleStoreConfig,
  type StoreOperation,
} from '@origintrail-official/dkg-storage';
import {
  FORMER_OXIGRAPH_VERSION,
  OXIGRAPH_VERSION,
  oxigraphBinaryLocations,
  oxigraphFileName,
  resolveOxigraphBinary,
  type OxigraphBinaryIo,
} from './oxigraph-binary.js';
import { readOxigraphOwnerRecord } from './oxigraph-owner-record.js';
import { createOxigraphStoreOwnership } from './oxigraph-store-ownership.js';
import {
  startOxigraphServer,
  type OxigraphServerHandle,
  type OxigraphServerIo,
} from './oxigraph-server.js';
import { formatWalBytes } from './oxigraph-wal.js';
import { resolveWalRestartThresholdBytes } from './oxigraph-wal-maintenance.js';
import {
  normalizeOxigraphMemoryLimits,
  type OxigraphMemoryLimits,
} from './oxigraph-launch-strategy.js';

/** Config value that opts a node into the daemon-managed local server. */
export const MANAGED_OXIGRAPH_BACKEND = 'oxigraph-server';

/** Default loopback bind port. Override via `store.options.port`. */
export const DEFAULT_OXIGRAPH_PORT = 7878;

const MANAGED_OXIGRAPH_CLIENT_TIMEOUT_GRACE_MS = 5_000;
const OXIGRAPH_0_5_IMPLICIT_HTTP_DEADLINE_MS = 60_000;
// Node timers (and AbortSignal.timeout) coerce any delay above 2^31-1 ms to 1ms
// with a TimeoutOverflowWarning — aborting the request almost immediately, the
// opposite of a long timeout. Cap the derived client timeout so an absurd
// operator-configured queryTimeoutS degrades to "very long", never "instant".
const MAX_NODE_TIMER_MS = 2_147_483_647;
const MAX_MANAGED_OXIGRAPH_QUERY_TIMEOUT_S = Math.floor(
  (MAX_NODE_TIMER_MS - MANAGED_OXIGRAPH_CLIENT_TIMEOUT_GRACE_MS) / 1_000,
);

/** A config value as one log line can show it: short, and never an object dump. */
function describeIgnoredOption(value: unknown): string {
  if (typeof value === 'string') {
    return JSON.stringify(value.length > 32 ? `${value.slice(0, 32)}...` : value);
  }
  if (typeof value === 'number' || typeof value === 'boolean' || value === null) return String(value);
  return `a value of type ${Array.isArray(value) ? 'array' : typeof value}`;
}

/** Same port validation as {@link planManagedOxigraph} — shared with status. */
export function resolveManagedOxigraphPort(
  options: Record<string, unknown> | undefined,
): number {
  const rawPort = options?.port;
  return typeof rawPort === 'number' && Number.isInteger(rawPort) && rawPort > 0 && rawPort < 65536
    ? rawPort
    : DEFAULT_OXIGRAPH_PORT;
}

function resolvePositiveIntegerOption(
  options: Record<string, unknown> | undefined,
  key: string,
): number | undefined {
  const value = options?.[key];
  return typeof value === 'number' && Number.isInteger(value) && value > 0
    ? value
    : undefined;
}

function clampNodeTimerMs(value: number): number {
  return Math.min(value, MAX_NODE_TIMER_MS);
}

function resolveManagedOxigraphCacheDir(
  options: Record<string, unknown> | undefined,
  dataDir: string,
): string {
  return typeof options?.cacheDir === 'string' && options.cacheDir.trim()
    ? options.cacheDir
    : join(dataDir, 'oxigraph');
}

function resolveManagedOxigraphStartupCacheDir(
  config: ConfigLike,
  dataDir: string,
): string | null {
  return config.store?.backend === MANAGED_OXIGRAPH_BACKEND
    ? resolveManagedOxigraphCacheDir(config.store.options, dataDir)
    : null;
}

function resolveManagedOxigraphLocation(
  options: Record<string, unknown> | undefined,
  dataDir: string,
): string {
  return typeof options?.location === 'string' && options.location.trim()
    ? options.location
    : join(dataDir, 'oxigraph-data');
}

/**
 * Whether the former release may open this store: it was the last one that
 * did, by the store's owner record, which names the binary of the last launch.
 * Without a record (none is written on Windows) the answer is yes, and the
 * resolver goes by its cache alone. With one that cannot be read it is no.
 */
async function mayOpenWithFormerRelease(location: string, platform?: NodeJS.Platform): Promise<boolean> {
  const last = await readOxigraphOwnerRecord(location);
  if (last.kind === 'absent') return true;
  return last.kind === 'v1'
    && basename(last.record.binaryPath) === oxigraphFileName(FORMER_OXIGRAPH_VERSION, platform);
}

interface ManagedOxigraphTimeoutCapabilities {
  nativeTimeoutSafe: boolean;
  implicitHttpDeadlineMs?: number;
}

/** One version/platform compatibility boundary for the bundled Oxigraph runtime. */
function resolveManagedOxigraphTimeoutCapabilities(
  platform: NodeJS.Platform,
  version: string,
): ManagedOxigraphTimeoutCapabilities {
  const isVersion0_5 = version.startsWith('0.5.');
  return {
    // Oxigraph 0.5.x on macOS retains one sleeping OS thread per completed
    // query until --timeout-s expires.
    nativeTimeoutSafe: !(platform === 'darwin' && isVersion0_5),
    // Oxigraph 0.5.x closes HTTP requests at 60 seconds when --timeout-s is
    // omitted, without cancelling evaluation.
    ...(isVersion0_5
      ? { implicitHttpDeadlineMs: OXIGRAPH_0_5_IMPLICIT_HTTP_DEADLINE_MS }
      : {}),
  };
}

interface ManagedOxigraphDeadlines {
  queryTimeoutS?: number;
  clientTimeoutMs: number;
}

/** Resolve the client deadline and an optional operator-requested native deadline. */
function resolveManagedOxigraphDeadlines(
  options: Record<string, unknown> | undefined,
  capabilities: ManagedOxigraphTimeoutCapabilities,
): ManagedOxigraphDeadlines {
  const configuredClientTimeoutMs = clampNodeTimerMs(
    resolvePositiveIntegerOption(options, 'clientTimeoutMs')
      ?? DEFAULT_SPARQL_HTTP_TIMEOUT_MS,
  );
  const configuredQueryTimeoutS = resolvePositiveIntegerOption(options, 'queryTimeoutS');
  if (configuredQueryTimeoutS === undefined) {
    return {
      queryTimeoutS: undefined,
      clientTimeoutMs: capabilities.implicitHttpDeadlineMs === undefined
        ? configuredClientTimeoutMs
        : Math.min(
            configuredClientTimeoutMs,
            capabilities.implicitHttpDeadlineMs - MANAGED_OXIGRAPH_CLIENT_TIMEOUT_GRACE_MS,
          ),
    };
  }
  const queryTimeoutS = Math.min(
    configuredQueryTimeoutS,
    MAX_MANAGED_OXIGRAPH_QUERY_TIMEOUT_S,
  );
  const minimumClientTimeoutMs = clampNodeTimerMs(
    queryTimeoutS * 1_000 + MANAGED_OXIGRAPH_CLIENT_TIMEOUT_GRACE_MS,
  );
  const resolvedClientTimeoutMs = configuredQueryTimeoutS !== undefined
      && configuredQueryTimeoutS > MAX_MANAGED_OXIGRAPH_QUERY_TIMEOUT_S
      ? MAX_NODE_TIMER_MS
      : Math.max(configuredClientTimeoutMs, minimumClientTimeoutMs);
  if (!capabilities.nativeTimeoutSafe) {
    return {
      queryTimeoutS: undefined,
      clientTimeoutMs: capabilities.implicitHttpDeadlineMs === undefined
        ? resolvedClientTimeoutMs
        : Math.min(
            resolvedClientTimeoutMs,
            capabilities.implicitHttpDeadlineMs - MANAGED_OXIGRAPH_CLIENT_TIMEOUT_GRACE_MS,
          ),
    };
  }
  return { queryTimeoutS, clientTimeoutMs: resolvedClientTimeoutMs };
}

interface StoreConfigLike {
  backend?: unknown;
  options?: Record<string, unknown>;
  graphSetIndex?: boolean | {
    enabled?: boolean;
    revalidateMs?: number;
  };
}

interface ConfigLike {
  store?: StoreConfigLike;
  largeLiteralStorage?: {
    enabled?: boolean;
    thresholdBytes?: number;
    directory?: string;
  };
  sharedMemoryPublicSnapshotStorage?: {
    enabled?: boolean;
    directory?: string;
    gc?: SnapshotGarbageCollectionConfigLike;
  };
}

interface SnapshotGarbageCollectionConfigLike {
  enabled?: boolean;
  intervalMs?: number;
  triggerFreeBytes?: number;
  targetFreeBytes?: number;
  hardReserveBytes?: number;
  minAgeMs?: number;
  staleTempAgeMs?: number;
}

interface ManagedSnapshotStorageConfig {
  enabled: boolean;
  directory: string;
  gc?: SnapshotGarbageCollectionConfigLike;
}

export interface ManagedOxigraphPlan {
  /** Loopback bind port. */
  port: number;
  /** RocksDB data directory (`oxigraph serve --location`). */
  location: string;
  /** Directory the verified binary is cached in. */
  cacheDir: string;
  /**
   * `store` config rewritten to the equivalent `sparql-http` backend so
   * the rest of boot treats it as a normal external endpoint. Endpoints
   * are filled in by {@link startManagedOxigraph} once the port is bound.
   */
  storeConfigTemplate: {
    backend: 'sparql-http';
    options: Record<string, unknown>;
    graphSetIndex?: StoreConfigLike['graphSetIndex'];
  };
  /**
   * largeLiteralStorage to apply when the operator didn't configure one.
   * External backends have no `options.path`, so the blob store would
   * throw without an explicit directory; we default it under the data dir
   * to preserve parity with the local Oxigraph default.
   */
  largeLiteralStorage: { enabled: boolean; thresholdBytes?: number; directory: string };
  /** Startup readiness deadline passed to the managed server supervisor. */
  readyTimeoutMs?: number;
  /** Optional native Oxigraph query timeout, passed as `oxigraph serve --timeout-s`. */
  queryTimeoutS?: number;
  /** Authoritative SPARQL HTTP client deadline; kept after a safe native timeout when both exist. */
  clientTimeoutMs: number;
  /** Finite limits applied to an isolated systemd user scope. */
  memoryLimits?: OxigraphMemoryLimits;
  /**
   * Retained WAL size that schedules an idle supervised reopen. Undefined
   * unless the operator set `store.options.walRestartThresholdBytes` to a
   * positive integer: the maintenance reopen is opt-in.
   */
  walRestartThresholdBytes?: number;
  /**
   * sharedMemoryPublicSnapshotStorage with a defaulted `directory`, set
   * only when the operator enabled it. Same rewrite hazard as
   * largeLiteralStorage: the local Oxigraph path infers a directory, but
   * after rewriting to `sparql-http` a config with `enabled: true` and no
   * explicit `directory` would fail validateStoreConfig(). Defaulted to
   * the same `swm-public-snapshots` dir createPublicSnapshotStore() uses.
   */
  sharedMemoryPublicSnapshotStorage?: ManagedSnapshotStorageConfig;
}

/**
 * Pure: decide how to launch the managed server from config, or return
 * null if this node isn't using `oxigraph-server`. Does no I/O.
 */
export function planManagedOxigraph(
  config: ConfigLike,
  dataDir: string,
  platform: NodeJS.Platform = process.platform,
  oxigraphVersion: string = OXIGRAPH_VERSION,
): ManagedOxigraphPlan | null {
  if (config.store?.backend !== MANAGED_OXIGRAPH_BACKEND) return null;

  const options = config.store.options ?? {};
  const port = resolveManagedOxigraphPort(options);
  const readyTimeoutMs = resolvePositiveIntegerOption(options, 'readyTimeoutMs');
  const walRestartThresholdBytes = resolveWalRestartThresholdBytes(
    options.walRestartThresholdBytes,
  );
  // Oxigraph 0.5.x implements `--timeout-s` with one sleeping OS thread per
  // query. Under sustained load those timer threads can exhaust the process
  // before they expire. Keep the native deadline opt-in; the HTTP adapter's
  // client deadline remains mandatory and onClientTimeout below restarts the
  // managed server so a timed-out evaluation cannot remain as a zombie.
  const {
    queryTimeoutS,
    clientTimeoutMs,
  } = resolveManagedOxigraphDeadlines(
    options,
    resolveManagedOxigraphTimeoutCapabilities(platform, oxigraphVersion),
  );
  const memoryLimits = normalizeOxigraphMemoryLimits({
    highMiB: options.memoryHighMiB,
    maxMiB: options.memoryMaxMiB,
  });
  const location = resolveManagedOxigraphLocation(options, dataDir);
  // Honour an operator `cacheDir` override (preserved by the wizard/flag flow)
  // the same way `location` is; fall back to the default binary cache dir.
  const cacheDir = resolveManagedOxigraphCacheDir(options, dataDir);

  const largeLiteralStorage = {
    enabled: config.largeLiteralStorage?.enabled ?? true,
    thresholdBytes: config.largeLiteralStorage?.thresholdBytes,
    directory: config.largeLiteralStorage?.directory ?? join(dataDir, 'literal-blobs'),
  };

  // Only defaulted when the operator opted in: the feature is disabled by
  // default, and validateStoreConfig() only requires a directory when
  // enabled === true. Mirrors createPublicSnapshotStore()'s default dir.
  const sharedMemoryPublicSnapshotStorage =
    config.sharedMemoryPublicSnapshotStorage?.enabled === true
      ? {
          enabled: true,
          directory:
            config.sharedMemoryPublicSnapshotStorage.directory ??
            join(dataDir, 'swm-public-snapshots'),
          ...(config.sharedMemoryPublicSnapshotStorage.gc === undefined
            ? {}
            : { gc: config.sharedMemoryPublicSnapshotStorage.gc }),
        }
      : undefined;

  const graphSetIndex = config.store?.graphSetIndex;
  const storeConfigTemplate: ManagedOxigraphPlan['storeConfigTemplate'] = {
    backend: 'sparql-http',
    // managedByDkg lets chain-reset wipe DROP ALL on the local RocksDB
    // we own end-to-end; queryEndpoint/updateEndpoint added at launch.
    options: {
      managedByDkg: true,
      timeout: clientTimeoutMs,
    },
  };
  if (graphSetIndex !== undefined) {
    storeConfigTemplate.graphSetIndex = graphSetIndex;
  }

  return {
    port,
    location,
    cacheDir,
    storeConfigTemplate,
    largeLiteralStorage,
    readyTimeoutMs,
    queryTimeoutS,
    clientTimeoutMs,
    memoryLimits,
    walRestartThresholdBytes,
    sharedMemoryPublicSnapshotStorage,
  };
}

export interface ManagedOxigraphResult {
  handle: OxigraphServerHandle;
  /** Drop-in replacement for `config.store`. */
  storeConfig: ManagedOxigraphRuntimeStoreConfigV1;
  largeLiteralStorage: { enabled: boolean; thresholdBytes?: number; directory: string };
  /** Set only when the operator enabled the feature (else leave config as-is). */
  sharedMemoryPublicSnapshotStorage?: ManagedSnapshotStorageConfig;
}

export interface StartManagedOxigraphOptions {
  config: ConfigLike;
  dataDir: string;
  log?: (msg: string) => void;
  platform?: NodeJS.Platform;
  arch?: string;
  binaryIo?: Partial<OxigraphBinaryIo>;
  serverIo?: Partial<OxigraphServerIo>;
  readyTimeoutMs?: number;
}

/**
 * Start the managed server if configured. Returns null when the node uses
 * a different backend (so callers can `const m = await start(...); if (m)
 * { config.store = m.storeConfig; ... }`). Throws if the binary can't be
 * fetched/verified and the release pinned before can't stand in for it, or if
 * the server never becomes ready — boot should treat that as fatal (a
 * misconfigured store is not safe to run half-up).
 *
 * A start never adopts or reuses a server that is already running: it stops
 * an earlier one the orphan reclaim recognises, fails while the store's LOCK
 * may still be held, and takes as ready only the child it spawned. A store
 * built from the config it returns declares `settlesEarlierProcessUpdates`
 * (storage's `adapters/sparql-http-read-graphs.ts`), which depends on this:
 * start-up lets a read-graph build an earlier process left go on, so no update
 * that process sent may still be running. Pinned by "stops an orphan that
 * still holds the store lock, then the new server starts on the same store"
 * (`oxigraph-orphan-native.test.ts`) and "fails boot without spawning or
 * recording when the store may still be held" (`oxigraph-orphan-lifecycle.test.ts`).
 */
export async function startManagedOxigraph(
  opts: StartManagedOxigraphOptions,
): Promise<ManagedOxigraphResult | null> {
  const cacheDir = resolveManagedOxigraphStartupCacheDir(opts.config, opts.dataDir);
  if (cacheDir === null) return null;
  const log = opts.log ?? (() => {});

  const binary = await resolveOxigraphBinary({
    cacheDir,
    platform: opts.platform,
    arch: opts.arch,
    log,
    io: opts.binaryIo,
    mayRunFormerRelease: () => mayOpenWithFormerRelease(
      resolveManagedOxigraphLocation(opts.config.store?.options, opts.dataDir), opts.platform,
    ),
  });
  // PATH fallbacks are operator-installed and may not match the bundled
  // release. Resolve timeout capabilities only after the executable itself
  // reports its version; never inherit OXIGRAPH_VERSION by accident.
  const plan = planManagedOxigraph(
    opts.config,
    opts.dataDir,
    opts.platform,
    binary.version,
  );
  if (plan === null) return null;

  // The maintenance reopen is opt-in, so say which way this node runs when
  // the operator touched the option: on at which size, or ignored and why.
  const configuredWalThreshold = opts.config.store?.options?.walRestartThresholdBytes;
  if (plan.walRestartThresholdBytes !== undefined) {
    log(
      `[oxigraph] WAL maintenance reopen is on: the store is reopened once `
      + `${formatWalBytes(plan.walRestartThresholdBytes)} of write-ahead log is retained `
      + `(store.options.walRestartThresholdBytes)`,
    );
  } else if (configuredWalThreshold !== undefined) {
    log(
      `[oxigraph] store.options.walRestartThresholdBytes must be a positive integer number of bytes; `
      + `ignoring ${describeIgnoredOption(configuredWalThreshold)}. The WAL maintenance reopen stays off`,
    );
  }

  // What the orphan reclaim recognises as this node's Oxigraph: an orphan
  // from an earlier release may run another binary this node could resolve.
  const binaries = await oxigraphBinaryLocations(binary, {
    cacheDir,
    platform: opts.platform,
    io: opts.binaryIo,
  });

  const handle = await startOxigraphServer({
    binaryPath: binary.path,
    location: plan.location,
    storeOwnership: (input) => createOxigraphStoreOwnership({ ...input, binaries }),
    port: plan.port,
    log,
    readyTimeoutMs: opts.readyTimeoutMs ?? plan.readyTimeoutMs,
    queryTimeoutS: plan.queryTimeoutS,
    memoryLimits: plan.memoryLimits,
    walRestartThresholdBytes: plan.walRestartThresholdBytes,
    platform: opts.platform,
    io: opts.serverIo,
  });

  const readRecoveryState = () => handle.getRecoveryState();
  const recoverTimedOutOperation = (operation: StoreOperation) => {
    handle.requestRestart(`${operation} exceeded the managed SPARQL client deadline`);
  };
  const runtimeStoreConfig: TripleStoreConfig = {
    backend: 'sparql-http',
    options: {
      ...plan.storeConfigTemplate.options,
      queryEndpoint: handle.queryEndpoint,
      updateEndpoint: handle.updateEndpoint,
    },
  };
  if (plan.storeConfigTemplate.graphSetIndex !== undefined) {
    runtimeStoreConfig.graphSetIndex = plan.storeConfigTemplate.graphSetIndex;
  }
  const storeConfig = createManagedOxigraphRuntimeStoreConfigV1(runtimeStoreConfig, {
    settlesEarlierProcessUpdates: true,
    getRecoveryState: readRecoveryState,
    registerActivity: () => handle.registerStoreActivity(),
    onClientTimeout: recoverTimedOutOperation,
    ...(handle.requestRecovery ? { requestRecovery: (generation: number, operation: StoreOperation) =>
      handle.requestRecovery!(generation, `${operation} exceeded the managed SPARQL client deadline`) } : {}),
  });

  return {
    handle,
    storeConfig,
    largeLiteralStorage: plan.largeLiteralStorage,
    sharedMemoryPublicSnapshotStorage: plan.sharedMemoryPublicSnapshotStorage,
  };
}
