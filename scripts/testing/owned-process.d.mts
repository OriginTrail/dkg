import type { ChildProcess, ChildProcessByStdio, SpawnOptions, SpawnOptionsWithStdioTuple, StdioNull, StdioPipe } from 'node:child_process';
import type { Readable, Writable } from 'node:stream';
export interface OwnedProcess {
  child: ChildProcess;
  readonly stdout: string;
  readonly stderr: string;
  readonly signalled: boolean;
  closed: Promise<{ code: number | null; signal: NodeJS.Signals | null; error?: Error }>;
  stop(): Promise<void>;
  ready<T>(probe: (context: { signal: AbortSignal; stdout(): string }) => T | undefined | Promise<T | undefined>, options?: { timeoutMs?: number; intervalMs?: number; signal?: AbortSignal }): Promise<T>;
  waitForExit(timeoutMs?: number): Promise<{ stdout: string; stderr: string }>;
}
export interface OwnProcessOptions { label?: string; graceMs?: number; killTimeoutMs?: number; stdinGraceMs?: number; kill?: (signal: NodeJS.Signals) => void }
export function ownProcess(child: ChildProcess, options?: OwnProcessOptions): OwnedProcess;
type TreeSpawnOptions<T> = Omit<T, 'detached' | 'windowsHide'>;
export function spawnOwnedTree(command: string, args: string[], spawnOptions: TreeSpawnOptions<SpawnOptionsWithStdioTuple<StdioPipe, StdioPipe, StdioNull>>, options?: Omit<OwnProcessOptions, 'kill'>): Omit<OwnedProcess, 'child'> & { child: ChildProcessByStdio<Writable, Readable, null> };
export function spawnOwnedTree(command: string, args: string[], spawnOptions: TreeSpawnOptions<SpawnOptions>, options?: Omit<OwnProcessOptions, 'kill'>): OwnedProcess;
