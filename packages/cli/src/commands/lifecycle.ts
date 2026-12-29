import { DEFAULT_STARTUP_TIMEOUT_MS, waitForDaemonReady, describeDaemonStartupFailure } from '../daemon/startup-wait.js';
import { Command } from 'commander';
import { readFileSync, existsSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { spawn, execSync } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { readFile, writeFile, unlink, appendFile } from 'node:fs/promises';
import { ethers } from 'ethers';
import { resolveRpcUrls } from '@origintrail-official/dkg-chain';
import {
  dkgAuthTokenPath,
  FAUCET_WALLETS_PER_REQUEST,
  getFundableWalletAddresses,
  requestFaucetFunding,
  resolveDkgConfigHome,
  toErrorMessage,
  hasErrorCode,
} from '@origintrail-official/dkg-core';
import yaml from 'js-yaml';
import {
  loadConfig, saveConfig, configExists, configPath, exitOnStoreConfigErrors,
  readPid, readApiPort, isProcessRunning, dkgDir, logPath, ensureDkgDir, removeApiPort,
  apiPortPath,
  loadNetworkConfig, loadProjectConfig, resolveAutoUpdateConfig, resolveAutoUpdateSource, resolveChainConfig,
  releasesDir, activeSlot, swapSlot,
  slotEntryPoint, isStandaloneInstall, repoDir, isDkgMonorepo,
  resolveContextGraphs, resolveNetworkDefaultContextGraphs,
  readNodeRoleFromConfigSync,
  type AutoUpdateConfig,
} from '../config.js';
import { resolveRetentionConfigOrExit } from '../retention-config.js';
import { resolveQueryConfigOrExit } from '../update/read-graph-rollback-target.js';
import { ApiClient, type DaemonStatusResponse } from '../api-client.js';
import {
  STORE_QUADS_REFRESH_AFTER_MS,
  type StoreQuadsStatusFields,
  type StoreReachability,
} from '../status-store-quads-wire.js';
import { parsePositiveIntegerOption, parsePositiveMsOption } from '../cli-option-parsers.js';
import { promptStoreBackend, applyStoreFlagsToConfig } from '../store-wizard.js';
import { embeddedStoreNote } from '../embedded-store-note.js';
import { runConfiguredSourceWorker } from '../source-worker-runner.js';
import { batchEntityQuads } from '../batching.js';
import {
  isLivenessProbeEnabled,
  startLivenessWatcher,
  LIVENESS_CONSECUTIVE_FAILURES_TO_KILL,
} from '../daemon/supervisor-liveness.js';
import { migrateToBlueGreen, noteEdgeLegacyReleases } from '../migration.js';
import { ensureRollbackNodeUiBundle } from '../rollback-node-ui.js';
import {
  isDaemonUnreachable,
  cliSleep,
  cliErrorMessage,
  STARTUP_BANNER,
  normalizeVersionTagRef,
  getCliVersion,
  parseOptionalVerifyTimeoutOption,
  loadStructuredFile,
  loadQuadsFromInput,
  probeHostForApiHost,
  selectedDkgHomeForEnv,
  withSelectedDkgHome,
  VERIFY_COLLECTION_TIMEOUT_MIN_MS,
  VERIFY_COLLECTION_TIMEOUT_MAX_MS,
  printCatchupStatus,
  runCatchupStatusCommand,
  printMessage,
  shortId,
  formatUptime,
  publishEntityBatches,
  formatPublisherJobOutput,
  formatPublisherJobValue,
  stripQuotes,
  formatQuadObject,
  stopDaemonIfRunning,
} from '../cli-helpers.js';
import type { ActionOpts, CatchupStatusCommandOptions } from '../cli-helpers.js';
import {
  cliWithTimeout,
  isCliKnownTransactionError,
  isCliRetryableRpcError,
  createCliEvmProviders,
  sendCliRawTransactionWithFailover,
  CLI_RPC_READ_STALL_TIMEOUT_MS,
  CLI_RPC_BROADCAST_TIMEOUT_MS,
} from '../cli-rpc.js';
import {
  appendSupervisorLog,
  supervisorWarn,
  maybeStartSupervisorLivenessWatcher,
  runDaemonSupervisor,
  runForegroundSupervisor,
} from '../cli-supervisor.js';
import { resolveDaemonNodeCommand } from '../daemon-entrypoint.js';
import { assertNodeRuntimeSupported } from '../node-runtime-preflight.js';
import { resolveShutdownPolicy } from '../daemon/shutdown-policy.js';
import {
  daemonShutdownCoordinator,
  reportDaemonShutdownResult,
  type DaemonShutdownCoordinator,
  type DaemonShutdownResult,
} from '../daemon/shutdown-wait.js';

interface StopCommandDependencies {
  connectApi(): Promise<{ shutdown(): Promise<unknown> }>;
  coordinator: DaemonShutdownCoordinator;
  log(message: string): void;
  error(message: string): void;
}

const defaultStopCommandDependencies: StopCommandDependencies = {
  connectApi: () => ApiClient.connect(),
  coordinator: daemonShutdownCoordinator,
  log: (message) => console.log(message),
  error: (message) => console.error(message),
};

/**
 * Whether `error` says that this home's API is not up, rather than that it
 * refused the request: the daemon has published no API port, or a public
 * bootstrap still answers in place of the API. A port that is published but
 * does not answer is not taken as proof, and neither is anything said by the
 * API that DKG_API_PORT names, which can be another node's.
 */
async function isApiNotUp(error: unknown): Promise<boolean> {
  if ((process.env.DKG_API_PORT || 'home') !== 'home') return false;
  const { httpStatus, responseBody } = error as { httpStatus?: number; responseBody?: { state?: unknown } };
  if (httpStatus !== undefined) return httpStatus === 503 && responseBody?.state === 'public-bootstrap-starting';
  return await readApiPort() === null;
}

/** Executable boundary for the user-facing `dkg stop` lifecycle. */
export async function executeStopCommand(
  dependencies: StopCommandDependencies = defaultStopCommandDependencies,
): Promise<boolean> {
  let result: DaemonShutdownResult;
  try {
    const client = await dependencies.connectApi();
    result = await dependencies.coordinator.stopViaApi(async () => {
      await client.shutdown();
      dependencies.log('Daemon stopping...');
    });
  } catch (error) {
    if (!await isApiNotUp(error)) throw error;
    result = await dependencies.coordinator.stopViaRequest();
    if (result.status === 'not-running') throw error;
  }
  return reportDaemonShutdownResult(result, dependencies);
}

// A display threshold, deliberately independent of the daemon's cache TTL:
// past it `dkg status` says how old the store count it prints is.
const STORE_QUADS_SHOW_AGE_AFTER_MS = 60_000;

/**
 * Whether `dkg status` should ask the daemon to refresh its store count, given
 * a plain status response. A count that is running, or a successful one
 * younger than STORE_QUADS_REFRESH_AFTER_MS, is shown as it is. Anything else
 * is re-checked (the daemon's cache TTL still limits the COUNTs): no count yet,
 * a failure (so a revived store stops showing UNREACHABLE), an old or unknown
 * age, and daemons that report no status or age. So the ten-minute bound holds
 * only for daemons that report `storeQuadsAgeMs`: against 10.0.7 to 10.0.18
 * every run asks, capped by that daemon's own 30 s cache, because treating an
 * ageless count as fresh would show the first count it ever cached forever.
 */
function shouldRefreshStoreQuads(s: StoreQuadsStatusFields): boolean {
  if (s.storeQuadsStatus === 'pending') return false;
  if (s.storeQuadsStatus !== 'ready') return true;
  return typeof s.storeQuadsAgeMs !== 'number' || s.storeQuadsAgeMs >= STORE_QUADS_REFRESH_AFTER_MS;
}

/** What `dkg status` prints from. */
interface DkgStatusReading {
  /**
   * The daemon's status, without a reachability field: the count request's
   * response when one was answered (that request makes no check), otherwise
   * the check's response with its result moved to `storeReachability`.
   */
  status: Omit<DaemonStatusResponse, 'storeReachability'>;
  /** This run's reachability check, which only the first request makes. */
  storeReachability: StoreReachability | undefined;
}

/**
 * Whether this run's check allows asking for a count: the store answered it,
 * or no check was made (a daemon without it, or a local store). A store that
 * failed the check or gave no answer gets no COUNT, and neither does a result
 * only a newer daemon sends.
 */
function checkAllowsCount(storeReachability: StoreReachability | undefined): boolean {
  return storeReachability === undefined || storeReachability === 'reachable';
}

/**
 * The status `dkg status` prints. Every run checks, cheaply, that the store
 * answers at all; the costly full-store COUNT is asked for only when the
 * cached count needs it (shouldRefreshStoreQuads) and the store answered that
 * check. The count request is best effort: the first response is complete,
 * so if the second fails (the daemon restarting between the two, say), the
 * first is printed.
 */
async function readDkgStatus(client: Pick<ApiClient, 'status'>): Promise<DkgStatusReading> {
  const { storeReachability, ...probed } = await client.status({ probeStore: true });
  const reading: DkgStatusReading = { status: probed, storeReachability };
  if (!probed.storeUrl || !checkAllowsCount(storeReachability) || !shouldRefreshStoreQuads(probed)) {
    return reading;
  }
  try {
    return { ...reading, status: await client.status({ includeStoreQuads: true }) };
  } catch {
    return reading;
  }
}

/** How old a cached count is, when that is worth saying. */
function describeCountAge(ageMs: number | null | undefined): string | undefined {
  // A cached result reports a null age only when the daemon's clock stepped
  // back past it; older daemons send no age at all.
  if (ageMs === null) return 'age unknown';
  if (typeof ageMs === 'number' && ageMs >= STORE_QUADS_SHOW_AGE_AFTER_MS) {
    return `checked ${formatUptime(ageMs)} ago`;
  }
  return undefined;
}

/**
 * The state part of the `dkg status` store line. This run's reachability
 * check outranks the cached count, which may be minutes old: a store that
 * failed it shows as UNREACHABLE alone, and one that gave no answer in time as
 * NOT RESPONDING next to its last successful count. A daemon that reports
 * `storeQuadsStatus` says what a missing count means; only an older daemon
 * that omits it keeps the legacy reading of `null` as unreachable.
 */
function formatStoreState(
  s: StoreQuadsStatusFields,
  storeReachability: StoreReachability | undefined,
): string {
  if (storeReachability === 'unreachable') return 'UNREACHABLE';
  const countAge = describeCountAge(s.storeQuadsAgeMs);
  if (storeReachability === 'no-answer') {
    // No answer in time says the store, or the daemon's queue for it, is
    // slow, not that it is down, so its last count still shows.
    if (s.storeQuadsStatus !== 'ready' || typeof s.storeQuads !== 'number') return 'NOT RESPONDING';
    const lastCount = [
      `last count ${s.storeQuads.toLocaleString()} quads`,
      ...(countAge === undefined ? [] : [countAge]),
      ...(s.storeQuadsRefreshing === true ? ['refreshing'] : []),
    ];
    return `NOT RESPONDING (${lastCount.join(', ')})`;
  }
  const status = s.storeQuadsStatus;
  if (status === 'pending') return 'CHECKING';
  if (status === 'not-requested') return 'NOT CHECKED';
  const age = countAge === undefined ? '' : ` (${countAge})`;
  // The daemon answers a refresh request with the result it already has while
  // the new count runs, so say that this one is about to be replaced.
  const refreshing = s.storeQuadsRefreshing === true ? ', refreshing' : '';
  if (status === 'unreachable') {
    // A store that answered this run's check is up even if the last count
    // failed; a COUNT can time out on a large store that answers an ASK.
    return storeReachability === 'reachable'
      ? `reachable, count failed${age}${refreshing}`
      : `UNREACHABLE${age}${refreshing}`;
  }
  if (typeof s.storeQuads === 'number') return `${s.storeQuads.toLocaleString()} quads${age}${refreshing}`;
  // A status this CLI does not know comes from a newer daemon, for which a
  // null count no longer implies an unreachable store.
  return status === undefined ? 'UNREACHABLE' : 'UNKNOWN';
}

export function registerLifecycleCommands(program: Command): void {
// ─── dkg start ───────────────────────────────────────────────────────

program
  .command('daemon-worker', { hidden: true })
  .description('Internal: run daemon worker process')
  .action(async () => {
    const { runDaemon } = await import('../daemon.js');
    await runDaemon(false);
  });

program
  .command('daemon-foreground-worker', { hidden: true })
  .description('Internal: run foreground daemon worker process')
  .action(async () => {
    const { runDaemon } = await import('../daemon.js');
    await runDaemon(true);
  });

program
  .command('daemon-supervisor', { hidden: true })
  .description('Internal: supervise daemon worker restarts')
  .action(async () => {
    process.exitCode = await runDaemonSupervisor();
  });

program
  .command('start')
  .description('Start the DKG daemon')
  .option('--timeout <ms>', 'Maximum wait for detached daemon API readiness', value => parsePositiveIntegerOption(value, '--timeout'), DEFAULT_STARTUP_TIMEOUT_MS)
  .option('-f, --foreground', 'Run in the foreground (don\'t daemonize)')
  .option(
    '--relay-preferred <multiaddr>',
    'Operator-preferred relay multiaddr to prioritise over the network relay set (repeatable; rc.9 PR-7). Multiple uses prepend in CLI-declaration order. See docs/messenger-operator.md for the relay-setup playbook.',
    (value: string, previous: string[] = []) => [...previous, value],
    [] as string[],
  )
  .action(async (opts: ActionOpts) => {
    if (!assertNodeRuntimeSupported((message) => console.error(message))) {
      process.exit(1);
      return;
    }
    if (!configExists()) {
      console.error('No config found. Run "dkg init" first.');
      process.exit(1);
    }

    if (Number(opts.timeout) > 2_147_483_647) throw new Error('--timeout must not exceed 2147483647 milliseconds');
    const bootConfig = await loadConfig();
    exitOnStoreConfigErrors(bootConfig, (message) => console.error(message));
    // OT-RFC-73 P10b: a bad queue-retention value is refused here, naming the key, before a detached daemon could hide it.
    resolveRetentionConfigOrExit(bootConfig.queueRetention, (message) => console.error(message));
    // OT-RFC-74: so is a bad `query` value, and read graphs that the rollback target would not recognize.
    await resolveQueryConfigOrExit(bootConfig, (message) => console.error(message));

    const pid = await readPid();
    if (pid && isProcessRunning(pid)) {
      console.error(`Daemon already running (PID ${pid}). Use "dkg stop" first.`);
      process.exit(1);
    }

    const daemonEnv: NodeJS.ProcessEnv = withSelectedDkgHome(process.env);
    // Validate at the user-facing boundary before migrations or a detached
    // child can hide the actionable configuration error.
    resolveShutdownPolicy(daemonEnv.DKG_SHUTDOWN_HARD_TIMEOUT_MS);

    // OT-RFC-41 §4.1 / Bundle B1a: blue-green slot initialization is
    // a Core-only concern under rc.12+. Edge nodes run directly from
    // the npm-global install. Pre-rc.12 Edge users may still have
    // legacy ~/.dkg/releases/ on disk; noteEdgeLegacyReleases() records
    // the slot version as a rollback target without auto-deleting the
    // directory (operator owns cleanup per RFC).
    if (!process.env.DKG_NO_BLUE_GREEN) {
      const startConfig = await loadConfig().catch(() => null);
      const startNodeRole = startConfig?.nodeRole ?? 'edge';
      if (startNodeRole === 'core') {
        await migrateToBlueGreen((msg) => console.log(msg), {
          allowRemoteBootstrap: false,
          repairLiveNodeUi: true,
        });
      } else {
        await noteEdgeLegacyReleases((msg) => console.log(msg));
      }
    }

    // rc.9 PR-7: forward --relay-preferred to the spawned daemon via
    // env var. Comma-separated so the receiver can split + filter
    // empty/duplicate entries in `lifecycle.ts`. Build an explicit
    // child env so an ambient DKG_RELAY_PREFERRED in the user's shell
    // does not silently affect `dkg start` when the flag is omitted.
    // Persistent config (`config.preferredRelays`) is a separate
    // source — the daemon merges both lists with the env taking
    // declaration order first.
    const relayPreferredOpt = Array.isArray(opts.relayPreferred) ? (opts.relayPreferred as string[]) : [];
    const cleanedRelayPreferred = relayPreferredOpt.map((s) => s.trim()).filter((s) => s.length > 0);
    if (cleanedRelayPreferred.length > 0) {
      daemonEnv.DKG_RELAY_PREFERRED = cleanedRelayPreferred.join(',');
      console.log(
        `Preferring ${cleanedRelayPreferred.length} operator relay(s) for this run (DKG_RELAY_PREFERRED env var set; see ~/.dkg/config.json#preferredRelays for persistence).`,
      );
    } else {
      delete daemonEnv.DKG_RELAY_PREFERRED;
    }

    if (opts.foreground) {
      await runForegroundSupervisor(daemonEnv);
      return;
    }

    // Spawn the detached supervisor through the same canonical command
    // boundary used for worker restarts and update verification.
    const daemonCommand = resolveDaemonNodeCommand('daemon-supervisor');
    const child = spawn(
      daemonCommand.executable,
      daemonCommand.args,
      {
        detached: true,
        stdio: ['ignore', 'ignore', 'ignore'],
        env: daemonEnv,
      },
    );
    child.unref();

    const ready = await waitForDaemonReady(child, probeHostForApiHost(bootConfig.apiHost), Number(opts.timeout));
    if (ready.status === 'ready') {
      const config = bootConfig;
      const startedPid = ready.pid;
      const port = ready.port;
      const host = probeHostForApiHost(config.apiHost);
      const hostDisplay = host.includes(':') ? `[${host}]` : host;
      const isTTY = process.stdout.isTTY;
      const cyan = (s: string) => isTTY ? `\x1b[4m\x1b[36m${s}\x1b[0m` : s;
      const yellow = (s: string) => isTTY ? `\x1b[33m${s}\x1b[0m` : s;
      console.log(isTTY ? STARTUP_BANNER : '');
      console.log(`  Node:       ${config.name} (PID ${startedPid})`);
      console.log(`  Node UI:    ${cyan(`http://${hostDisplay}:${port}/ui`)}`);
      console.log(`  GitHub:     ${cyan(loadProjectConfig().githubUrl)}`);
      console.log(`  Discord:    ${cyan('https://discord.com/invite/xCaY7hvNwD')}`);
      console.log(`  Logs:       ${logPath()}`);
      console.log('');
      return;
    }
    console.error(`${describeDaemonStartupFailure(ready)} Check logs: ${logPath()}`);
    process.exit(1);
  });

// ─── dkg stop ────────────────────────────────────────────────────────

program
  .command('stop')
  .description('Stop the DKG daemon')
  .action(async () => {
    try {
      if (!await executeStopCommand()) process.exit(1);
    } catch (err) {
      console.error(toErrorMessage(err));
      process.exit(1);
    }
  });

// ─── dkg status ──────────────────────────────────────────────────────

program
  .command('status')
  .description('Show node status')
  .action(async () => {
    try {
      const client = await ApiClient.connect({ allowConfigFallback: true });
      const { status: s, storeReachability } = await readDkgStatus(client);
      const uptime = formatUptime(s.uptimeMs);
      console.log(`  Node:      ${s.name}`);
      console.log(`  Role:      ${s.nodeRole ?? 'edge'}`);
      if (s.networkConfig) console.log(`  Config:    ${s.networkConfig}`);
      console.log(`  Network:   ${s.networkId ?? '—'}`);
      console.log(`  PeerId:    ${s.peerId}`);
      console.log(`  Uptime:    ${uptime}`);
      // Sent only to a node-operator token: the Node.js release the daemon runs on.
      if (s.runtime?.nodeVersion) console.log(`  Runtime:   Node.js ${s.runtime.nodeVersion}`);
      console.log(`  Peers:     ${s.connectedPeers}`);
      console.log(`  Relay:     ${s.relayConnected ? 'connected' : 'not connected'}`);
      // Backend visibility: local backends print just the name (file
      // bytes are graphed via /api/dashboard); external backends print
      // backend + endpoint + quad count, falling back to a clear
      // "unreachable" signal when the store fails this run's reachability
      // check. The first request on a cold daemon starts the count and
      // renders as CHECKING (see formatStoreState).
      const backend = s.storeBackend ?? 'oxigraph-worker';
      if (s.storeUrl) {
        console.log(`  Store:     ${backend} (${s.storeUrl}) — ${formatStoreState(s, storeReachability)}`);
      } else {
        console.log(`  Store:     ${backend}`);
        const note = embeddedStoreNote(backend);
        if (note) console.log(`             ${note}`);
      }
      if ((s.contextGraphIdentity?.nameHashOnly ?? 0) > 0 && s.contextGraphIdentity?.message) {
        console.log(`  Graphs:    ${s.contextGraphIdentity.message}`);
      }
      if (client.controlPlaneWarning) console.warn(client.controlPlaneWarning);
    } catch (err) {
      console.error(toErrorMessage(err));
      process.exit(1);
    }
  });

}
