import { spawn, spawnSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';

/** Signals a child started by spawnOwnedTree, and its descendants. */
function signalTree(child, signal) {
  if (!child.pid) return;
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    return;
  }
  try { process.kill(-child.pid, signal); } catch (error) { if (error.code !== 'ESRCH') throw error; }
}

/**
 * Attach immediately after spawn. Services supply readiness; this utility owns lifetime.
 * `stdinGraceMs` ends stdin first and waits that long before signalling.
 */
export function ownProcess(child, options = {}) {
  return createOwner(child, { ...options, kill: options.kill ?? (signal => child.kill(signal)) });
}

/** `sweep` ends what is left once the child has closed. */
function createOwner(child, { label = 'Owned child', graceMs = 1200, killTimeoutMs = 2000, stdinGraceMs, kill, sweep }) {
  let stdout = '';
  let stderr = '';
  let spawnError;
  let result;
  let stopping;
  let signalled = false;
  const capture = (previous, chunk) => (previous + chunk.toString()).slice(-2 * 1024 * 1024);
  const onStdout = (chunk) => { stdout = capture(stdout, chunk); };
  const onStderr = (chunk) => { stderr = capture(stderr, chunk); };
  const onError = (error) => { spawnError = error; };
  child.stdout?.on('data', onStdout);
  child.stderr?.on('data', onStderr);
  child.once('error', onError);
  // close, not exit, proves stdio has drained and retains late failure diagnostics.
  const closed = new Promise((resolve) => child.once('close', (code, signal) => {
    result = { code, signal, error: spawnError };
    child.stdout?.off('data', onStdout);
    child.stderr?.off('data', onStderr);
    child.off('error', onError);
    resolve(result);
  }));
  // The child can have exited while a descendant still holds its output open.
  const failure = () => new Error(`${label} closed (code ${result?.code ?? child.exitCode}, signal ${result?.signal ?? child.signalCode})${spawnError ? `: ${spawnError.message}` : ''}`);
  const diagnosticError = (error) => new Error(`${error.message}\nstderr: ${stderr}\nstdout: ${stdout}`, { cause: error });
  async function deadline(promise, timeoutMs) {
    let timer;
    try {
      return await Promise.race([promise, new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out after ${timeoutMs} ms`)), timeoutMs);
      })]);
    } finally { clearTimeout(timer); }
  }
  const signalChild = (signal) => {
    // An exit before the signal is the child's own, even if descendants keep its output open.
    if (child.exitCode === null && child.signalCode === null) signalled = true;
    kill(signal);
  };
  async function shutdown() {
    if (result) return;
    if (stdinGraceMs !== undefined) {
      child.stdin?.end();
      try { return void await deadline(closed, stdinGraceMs); } catch { /* Still running: signal it. */ }
    }
    signalChild('SIGTERM');
    try { await deadline(closed, graceMs); }
    catch {
      signalChild('SIGKILL');
      // Never delete a service's files or claim teardown before close.
      await deadline(closed, killTimeoutMs);
    }
  }
  const owner = {
    child, closed,
    /** Whether stop() had to signal the child while it was still running. */
    get signalled() { return signalled; },
    get stdout() { return stdout; },
    get stderr() { return stderr; },
    stop() {
      stopping ??= shutdown().finally(() => sweep?.());
      return stopping;
    },
    async ready(probe, { timeoutMs = 45_000, intervalMs = 100, signal } = {}) {
      const controller = new AbortController();
      const probeSignal = signal ? AbortSignal.any([controller.signal, signal]) : controller.signal;
      let onAbort;
      try {
        signal?.throwIfAborted();
        const value = await deadline(Promise.race([
          closed.then(() => { throw failure(); }),
          ...(signal ? [new Promise((_, reject) => {
            onAbort = () => reject(signal.reason);
            signal.addEventListener('abort', onAbort, { once: true });
          })] : []),
          (async () => {
            while (true) {
              probeSignal.throwIfAborted();
              const value = await probe({ signal: probeSignal, stdout: () => stdout });
              if (value !== undefined) return value;
              await delay(intervalMs, undefined, { signal: probeSignal });
            }
          })(),
        ]), timeoutMs);
        if (result || spawnError || child.exitCode != null || child.signalCode != null) throw failure();
        return value;
      } catch (error) {
        controller.abort();
        await owner.stop();
        throw diagnosticError(error);
      } finally {
        controller.abort();
        if (onAbort) signal.removeEventListener('abort', onAbort);
      }
    },
    async waitForExit(timeoutMs = 300_000) {
      try {
        const exit = await deadline(closed, timeoutMs);
        if (exit.error || exit.code !== 0 || exit.signal) throw failure();
        return { stdout, stderr };
      } catch (error) {
        await owner.stop();
        throw diagnosticError(error);
      }
    },
  };
  return owner;
}

/**
 * Starts a child and owns its descendants too. On POSIX the child leads its own process
 * group, which gets every signal, and a final sweep ends descendants that let go of the
 * child's output. Windows finds descendants only through a running parent, so one that
 * outlives the child is not stopped there. Takes ownProcess's options except `kill`.
 */
export function spawnOwnedTree(command, args, spawnOptions, options) {
  const windows = process.platform === 'win32';
  const child = spawn(command, args, { ...spawnOptions, detached: !windows, windowsHide: true });
  const kill = signal => signalTree(child, signal);
  return createOwner(child, { ...options, kill, sweep: windows ? undefined : () => kill('SIGKILL') });
}
