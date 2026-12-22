import type { ChildProcess } from 'node:child_process';
export interface OwnedProcess {
  child: ChildProcess;
  readonly stdout: string;
  readonly stderr: string;
  closed: Promise<{ code: number | null; signal: NodeJS.Signals | null; error?: Error }>;
  stop(): Promise<void>;
  ready<T>(probe: (context: { signal: AbortSignal; stdout(): string }) => T | undefined | Promise<T | undefined>, options?: { timeoutMs?: number; intervalMs?: number; signal?: AbortSignal }): Promise<T>;
  waitForExit(timeoutMs?: number): Promise<{ stdout: string; stderr: string }>;
}
export function ownProcess(child: ChildProcess, options?: { label?: string; graceMs?: number; killTimeoutMs?: number; kill?: (signal: NodeJS.Signals) => void }): OwnedProcess;
export function ownProcessGroup(child: ChildProcess, options?: { label?: string; graceMs?: number; killTimeoutMs?: number }): OwnedProcess;

export class ShutdownError extends Error {}
export function runOwnedCommand(label: string, command: string, args: string[], options: import('node:child_process').SpawnOptions, signal?: AbortSignal, timeoutMs?: number): Promise<{ stdout: string; stderr: string }>;
