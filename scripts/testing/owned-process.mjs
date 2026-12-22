import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';

/** Attach immediately after spawn. Services supply readiness; this utility owns lifetime. */
export function ownProcess(child, options = {}) {
  const target = {
    signal: options.kill ?? (signal => child.kill(signal)),
    signalAfterExit: options.signalAfterExit ?? false,
  };
  return ownTarget(child, target, options);
}

function ownTarget(child, target, { label = 'Owned child', graceMs = 1200, killTimeoutMs = 2000 }) {
  let stdout = '';
  let stderr = '';
  let spawnError;
  let result;
  let stopping;
  let shutdownError;
  const kill = target.signal;
  const force = target.force ?? (() => kill('SIGKILL'));
  const capture = (previous, chunk) => (previous + chunk.toString()).slice(-2 * 1024 * 1024);
  const onStdout = (chunk) => { stdout = capture(stdout, chunk); };
  const onStderr = (chunk) => { stderr = capture(stderr, chunk); };
  const onError = (error) => { spawnError = error; };
  child.stdout?.on('data', onStdout);
  child.stderr?.on('data', onStderr);
  child.once('error', onError);
  // Close drains both pipes. If signalling the group fails, a descendant can
  // keep them open forever. All consumers then see the same shutdown failure.
  const { promise: closed, resolve: finish, reject: fail } = Promise.withResolvers();
  closed.catch(() => {}); // A service may be between readiness and stop.
  const shutdownFailure = cause => {
    if (shutdownError) return shutdownError;
    shutdownError = cause instanceof ShutdownError ? cause
      : new ShutdownError(cause?.message ?? String(cause), { cause });
    // Failed teardown has no bounded close to await. Drop our own event-loop
    // handles, preserving the error and the caller's scratch files for diagnosis.
    // A normal close still waits for both output streams to drain.
    child.unref();
    // A registry child also owns an IPC channel independent of its pipes.
    child.channel?.unref();
    if (child.connected) child.disconnect();
    for (const stream of [child.stdin, child.stdout, child.stderr]) stream?.destroy();
    fail(shutdownError);
    return shutdownError;
  };
  child.once('close', (code, signal) => {
    result = { code, signal, error: spawnError };
    child.stdout?.off('data', onStdout);
    child.stderr?.off('data', onStderr);
    child.off('error', onError);
    finish(result);
  });
  if (target.force) child.once('exit', () => {
    if (shutdownError) return;
    try { force(); }
    catch (cause) { shutdownFailure(cause); }
  });

  const failure = () => new Error(`${label} closed (code ${result?.code}, signal ${result?.signal})${spawnError ? `: ${spawnError.message}` : ''}`);
  const diagnosticError = (error) => new Error(`${error.message}\nstderr: ${stderr}\nstdout: ${stdout}`, { cause: error });
  async function deadline(promise, timeoutMs) {
    let timer;
    try {
      return await Promise.race([promise, new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out after ${timeoutMs} ms`)), timeoutMs);
      })]);
    } finally { clearTimeout(timer); }
  }
  async function wait(timeoutMs, signal, operation) {
    const controller = new AbortController();
    const lifetime = signal ? AbortSignal.any([controller.signal, signal]) : controller.signal;
    let cancel;
    try {
      signal?.throwIfAborted();
      const value = await deadline(Promise.race([
        new Promise((_, reject) => {
          cancel = () => reject(lifetime.reason);
          lifetime.addEventListener('abort', cancel, { once: true });
        }),
        operation(lifetime),
      ]), timeoutMs);
      signal?.throwIfAborted();
      return value;
    } catch (error) {
      controller.abort();
      await owner.stop();
      if (signal?.aborted) throw signal.reason;
      throw diagnosticError(error);
    } finally {
      if (cancel) lifetime.removeEventListener('abort', cancel);
      controller.abort();
    }
  }
  const owner = {
    child, closed,
    get stdout() { return stdout; },
    get stderr() { return stderr; },
    stop() {
      stopping ??= (async () => {
        if (shutdownError) throw shutdownError;
        // exit precedes close when a descendant inherits a pipe. A caller's
        // group terminator still owns it unless the exit hook already ran.
        const exited = child.exitCode != null || child.signalCode != null;
        if (result || (exited && !target.signalAfterExit)) {
          await deadline(closed, killTimeoutMs);
          return;
        }
        kill('SIGTERM');
        try { await deadline(closed, graceMs); }
        catch (error) {
          if (error instanceof ShutdownError) throw error;
          force();
          await deadline(closed, killTimeoutMs);
        }
      })().catch(error => { throw shutdownFailure(error); });
      return stopping;
    },
    async ready(probe, { timeoutMs = 45_000, intervalMs = 100, signal } = {}) {
      return wait(timeoutMs, signal, async probeSignal => {
        const value = await Promise.race([
          closed.then(() => { throw failure(); }),
          (async () => {
            while (true) {
              probeSignal.throwIfAborted();
              const value = await probe({ signal: probeSignal, stdout: () => stdout });
              if (value !== undefined) return value;
              await delay(intervalMs, undefined, { signal: probeSignal });
            }
          })(),
        ]);
        if (result || spawnError || child.exitCode != null || child.signalCode != null) throw failure();
        return value;
      });
    },
    async waitForExit(timeoutMs = 300_000, signal) {
      return wait(timeoutMs, signal, async () => {
        const exit = await closed;
        if (exit.error || exit.code !== 0 || exit.signal) throw failure();
        return { stdout, stderr };
      });
    },
  };
  return owner;
}

// Create the POSIX group before granting ownership of its descendants.
export function spawnProcessGroup(command, args, spawnOptions = {}, options = {}) {
  return ownProcessGroup(spawn(command, args, { ...spawnOptions, detached: true }), options);
}

/** Attach to a detached group leader spawned at a statically traceable call site. */
export function ownProcessGroup(child, options = {}) {
  const kill = signal => {
    if (!child.pid) return;
    try { process.kill(-child.pid, signal); }
    catch (error) { if (error.code !== 'ESRCH') throw error; }
  };
  const signal = options.kill ?? kill;
  let forced = false;
  const force = () => {
    if (forced) return;
    forced = true;
    signal('SIGKILL');
  };
  return ownTarget(child, { signal, force }, options);
}

export class ShutdownError extends Error {}
