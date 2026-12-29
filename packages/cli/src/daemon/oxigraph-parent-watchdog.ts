import { spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { constants as osConstants } from 'node:os';
import {
  readCgroupOomKill,
  readCgroupOomSnapshot,
  type CgroupOomSnapshot,
} from './oxigraph-memory.js';

export const OXIGRAPH_WATCHDOG_OOM_MARKER =
  '[oxigraph-watchdog] scoped child OOM-killed by cgroup memory cap (or host OOM)';

/**
 * SIGTERM → SIGKILL grace for Oxigraph, shared by every path that stops it.
 * GH#1400 — a LEAK GUARD, not a flush window. Oxigraph installs no SIGTERM
 * handler (measured on 0.5.8, and the same code in 0.5.14), so the child dies
 * by default disposition and the WAL is byte-identical across the signal.
 * Raising this cannot buy a RocksDB flush; it would only delay teardown.
 */
export const OXIGRAPH_STOP_GRACE_MS = 5_000;

/**
 * How the daemon launched this watchdog. `systemd-scope` places Oxigraph in a
 * sibling cgroup that stopping the daemon's service does not reach; `direct`
 * leaves it inside the daemon's own process tree and cgroup.
 */
export type OxigraphWatchdogLaunchMode = 'direct' | 'systemd-scope';

export interface OxigraphParentWatchdogOptions {
  parentPid: number;
  command: string;
  args: readonly string[];
  launchMode?: OxigraphWatchdogLaunchMode;
  pollIntervalMs?: number;
  stopGraceMs?: number;
  spawnChild?: typeof spawn;
  isProcessAlive?: (pid: number) => boolean;
  /** This process's current parent PID. */
  readParentPid?: () => number;
  readOomSnapshot?: (pid: number) => CgroupOomSnapshot | null;
  readOomKill?: (dir: string) => number | null;
}

export interface OxigraphParentWatchdogResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  parentLost: boolean;
  oomKilled: boolean;
}

export interface OxigraphParentWatchdogHandle {
  child: ChildProcess;
  result: Promise<OxigraphParentWatchdogResult>;
  stop(signal?: NodeJS.Signals): void;
}

export interface OxigraphWatchdogLaunchPlan {
  readonly command: string;
  readonly args: readonly string[];
  readonly protectedByParentDeathSignal: boolean;
}

/**
 * Pure host-policy seam; runtime callers cannot select a different platform.
 * Only a scoped child needs the kernel parent-death signal (and util-linux
 * `setpriv`): a direct child stays in the daemon's cgroup, so stopping the
 * service still reaches it, and requiring `setpriv` there would stop musl
 * hosts (which run a PATH Oxigraph and often lack util-linux) from starting.
 */
export function buildOxigraphWatchdogLaunchPlan(
  platform: NodeJS.Platform,
  watchdogPid: number,
  command: string,
  args: readonly string[],
  launchMode: OxigraphWatchdogLaunchMode = 'systemd-scope',
): OxigraphWatchdogLaunchPlan {
  if (platform !== 'linux' || launchMode === 'direct') {
    return Object.freeze({
      command,
      args: Object.freeze([...args]),
      protectedByParentDeathSignal: false,
    });
  }
  return Object.freeze({
    command: 'setpriv',
    args: Object.freeze([
      '--pdeathsig', 'SIGKILL', '--', '/bin/sh', '-c',
      '[ "$PPID" = "$1" ] || exit 125; shift; exec "$@"',
      'dkg-oxigraph-child', String(watchdogPid), command, ...args,
    ]),
    protectedByParentDeathSignal: true,
  });
}

function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Keep Oxigraph tied to the DKG daemon worker. A worker SIGKILLed by the
 * supervisor's liveness watchdog cannot stop its children, and systemd may
 * place Oxigraph in a sibling cgroup. The typed watchdog forwards shutdown
 * signals and terminates Oxigraph when the original daemon PID disappears.
 * For a scoped child on Linux, a kernel parent-death signal also covers
 * abrupt death of the watchdog itself.
 */
export function startOxigraphParentWatchdog(
  opts: OxigraphParentWatchdogOptions,
): OxigraphParentWatchdogHandle {
  if (!Number.isInteger(opts.parentPid) || opts.parentPid <= 0) {
    throw new Error('Oxigraph parent watchdog requires a positive parent PID');
  }
  if (!opts.command) throw new Error('Oxigraph parent watchdog requires a command');

  const spawnChild = opts.spawnChild ?? spawn;
  const isProcessAlive = opts.isProcessAlive ?? processIsAlive;
  const readParentPid = opts.readParentPid ?? (() => process.ppid);
  const readOomSnapshot = opts.readOomSnapshot ?? readCgroupOomSnapshot;
  const readOomKill = opts.readOomKill ?? readCgroupOomKill;
  const pollIntervalMs = opts.pollIntervalMs ?? 1_000;
  const stopGraceMs = opts.stopGraceMs ?? OXIGRAPH_STOP_GRACE_MS;
  if (!Number.isInteger(stopGraceMs) || stopGraceMs <= 0) {
    throw new Error('Oxigraph watchdog stop grace must be a positive integer');
  }
  // setpriv execs the command with PR_SET_PDEATHSIG installed. The shell
  // checks PPID AFTER installing it, closing the fork/prctl race: if this
  // watchdog died before setpriv ran, do not start an orphan database.
  // All variable values are positional arguments, never shell source.
  // Fail closed if util-linux setpriv is unavailable; do not launch an
  // unprotected store in a sibling systemd scope.
  const launch = buildOxigraphWatchdogLaunchPlan(
    process.platform,
    process.pid,
    opts.command,
    opts.args,
    opts.launchMode,
  );
  const child = spawnChild(launch.command, [...launch.args], { stdio: 'inherit' });
  // The watchdog already runs inside the transient scope, so it can retain a
  // valid baseline and re-read memory.events while the scope still contains
  // this process. The parent supervisor cannot reliably do that after exit:
  // systemd may remove the empty cgroup before its ChildProcess callback runs.
  // A direct watchdog shares the daemon's cgroup; it passes SIGKILL on as exit
  // 137 and leaves OOM attribution to the daemon, as before it was wrapped.
  const oomSnapshot = opts.launchMode === 'direct' ? null : readOomSnapshot(process.pid);
  let parentLost = false;
  let stopping = false;
  let settled = false;
  let killTimer: ReturnType<typeof setTimeout> | undefined;

  const stop = (signal: NodeJS.Signals = 'SIGTERM'): void => {
    if (stopping || settled) return;
    stopping = true;
    child.kill(signal);
    if (signal !== 'SIGKILL') {
      killTimer = setTimeout(() => {
        if (!settled) child.kill('SIGKILL');
      }, stopGraceMs);
      killTimer.unref?.();
    }
  };

  // A direct watchdog is the daemon's own child, so the daemon's death
  // reparents it at once. That cannot be mistaken for a live daemon the way
  // a recycled PID can. A scoped watchdog is started through systemd-run.
  const parentGone = (): boolean =>
    (opts.launchMode === 'direct' && readParentPid() !== opts.parentPid)
    || !isProcessAlive(opts.parentPid);
  const timer = setInterval(() => {
    if (stopping || !parentGone()) return;
    parentLost = true;
    stop();
  }, pollIntervalMs);
  timer.unref?.();

  const result = new Promise<OxigraphParentWatchdogResult>((resolveResult, reject) => {
    const cleanup = (): void => {
      settled = true;
      clearInterval(timer);
      clearTimeout(killTimer);
    };
    child.once('error', (error) => {
      cleanup();
      reject(new Error(
        `Could not start protected Oxigraph child${launch.protectedByParentDeathSignal
          ? ' (requires util-linux setpriv)'
          : ''}: ${error.message}`,
        { cause: error },
      ));
    });
    child.once('exit', (code, signal) => {
      cleanup();
      const sigkillCompatibleExit = signal === 'SIGKILL' || code === 137;
      const oomKillNow = oomSnapshot ? readOomKill(oomSnapshot.dir) : null;
      const oomKilled = sigkillCompatibleExit
        && typeof oomKillNow === 'number'
        && oomKillNow > oomSnapshot!.oomKill;
      resolveResult({ code, signal, parentLost, oomKilled });
    });
  });

  return {
    child,
    result,
    stop,
  };
}

export const OXIGRAPH_WATCHDOG_DIRECT_FLAG = '--direct';

export function parseOxigraphParentWatchdogArgs(argv: readonly string[]): {
  parentPid: number;
  command: string;
  args: string[];
  launchMode: OxigraphWatchdogLaunchMode;
} {
  const launchMode: OxigraphWatchdogLaunchMode = argv[0] === OXIGRAPH_WATCHDOG_DIRECT_FLAG
    ? 'direct'
    : 'systemd-scope';
  const [rawParentPid, command, ...args] = launchMode === 'direct' ? argv.slice(1) : argv;
  const parentPid = Number(rawParentPid);
  if (!Number.isInteger(parentPid) || parentPid <= 0 || !command) {
    throw new Error(
      `Usage: oxigraph-parent-watchdog [${OXIGRAPH_WATCHDOG_DIRECT_FLAG}] <parent-pid> <command> [args...]`,
    );
  }
  return { parentPid, command, args, launchMode };
}

export function conventionalSignalExitCode(signal: NodeJS.Signals): number {
  const signalNumber = osConstants.signals[signal];
  return 128 + (typeof signalNumber === 'number' ? signalNumber : 1);
}

async function main(): Promise<void> {
  const parsed = parseOxigraphParentWatchdogArgs(process.argv.slice(2));
  const handle = startOxigraphParentWatchdog(parsed);
  let forwardedSignal: NodeJS.Signals | null = null;
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) {
    process.once(signal, () => {
      forwardedSignal = signal;
      handle.stop(signal);
    });
  }

  const result = await handle.result;
  if (result.oomKilled) {
    process.stderr.write(`${OXIGRAPH_WATCHDOG_OOM_MARKER}\n`);
    process.exitCode = 200;
    return;
  }
  if (forwardedSignal || result.parentLost) {
    process.exitCode = 0;
    return;
  }
  if (result.signal) {
    // Re-raising SIGTERM/SIGINT/SIGHUP would hit the forwarding listeners
    // installed above and could turn an unexpected child death into exit 0.
    // Preserve signal semantics explicitly without re-entering those handlers.
    process.exitCode = conventionalSignalExitCode(result.signal);
    return;
  }
  process.exitCode = result.code ?? 1;
}

const invokedPath = process.argv[1] ? resolve(process.argv[1]) : '';
if (invokedPath === fileURLToPath(import.meta.url)) {
  void main().catch((error) => {
    process.stderr.write(`[oxigraph-watchdog] ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
