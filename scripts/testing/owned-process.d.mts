import type { ChildProcess, SpawnOptions } from 'node:child_process';
export interface OwnedProcess {
  child: ChildProcess;
  readonly stdout: string;
  readonly stderr: string;
  closed: Promise<{ code: number | null; signal: NodeJS.Signals | null; error?: Error }>;
  stop(): Promise<void>;
  ready<T>(probe: (context: { signal: AbortSignal; stdout(): string }) => T | undefined | Promise<T | undefined>, options?: { timeoutMs?: number; intervalMs?: number; signal?: AbortSignal }): Promise<T>;
  waitForExit(timeoutMs?: number, signal?: AbortSignal): Promise<{ stdout: string; stderr: string }>;
}
export function ownProcess(child: ChildProcess, options?: { signalAfterExit?: boolean; label?: string; graceMs?: number; killTimeoutMs?: number; kill?: (signal: NodeJS.Signals) => void }): OwnedProcess;
export function ownProcessGroup(child: ChildProcess, options?: Parameters<typeof ownProcess>[1]): OwnedProcess;
export function spawnProcessGroup(command: string, args: readonly string[], spawnOptions?: SpawnOptions, options?: { label?: string; graceMs?: number; killTimeoutMs?: number; kill?: (signal: NodeJS.Signals) => void }): OwnedProcess;

export class ShutdownError extends Error {}
