import type { ChildProcessWithoutNullStreams } from 'node:child_process';

export interface InventoryFaultChildResult {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stdout: string;
  readonly stderr: string;
}

/** Own the child from spawn through closed stdio, including a failed boundary wait or assertion. */
export async function runInventoryChildAtBoundary(
  child: ChildProcessWithoutNullStreams,
  boundary: string,
  atBoundary: () => Promise<void> = async () => {},
  timeoutMs = 15_000,
): Promise<InventoryFaultChildResult> {
  let stdout = '', stderr = '';
  let resolveBoundary!: () => void, rejectBoundary!: (error: Error) => void;
  const reached = new Promise<void>((resolve, reject) => { resolveBoundary = resolve; rejectBoundary = reject; });
  const onStdout = (chunk: Buffer | string) => {
    stdout += String(chunk);
    if (stdout.includes(`BOUNDARY:${boundary}\n`)) resolveBoundary();
  };
  const onStderr = (chunk: Buffer | string) => { stderr += String(chunk); };
  const onError = (error: Error) => rejectBoundary(error);
  const onExit = (code: number | null, signal: NodeJS.Signals | null) => rejectBoundary(new Error(
    `child exited before ${boundary}: code=${code} signal=${signal} stderr=${stderr}`,
  ));
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', onStdout);
  child.stderr.on('data', onStderr);
  child.on('error', onError);
  child.on('exit', onExit);
  // `close` follows both exit and spawn failure, and guarantees that the pipes are closed.
  const closed = new Promise<InventoryFaultChildResult>(resolve => {
    child.once('close', (code, signal) => resolve({ code, signal, stdout, stderr }));
  });
  const timer = setTimeout(() => rejectBoundary(new Error(
    `child did not reach ${boundary}; stdout=${stdout} stderr=${stderr}`,
  )), timeoutMs);
  try {
    await reached;
    clearTimeout(timer);
    await atBoundary();
  } finally {
    clearTimeout(timer);
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await closed;
    child.stdout.off('data', onStdout);
    child.stderr.off('data', onStderr);
    child.off('error', onError);
    child.off('exit', onExit);
  }
  return closed;
}
