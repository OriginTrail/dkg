export interface DevnetMining {
  readonly stopped: boolean;
  stop(): Promise<void>;
  start(): Promise<void>;
  startNow(): void;
}
export function devnetMining(rpcUrl: string, options?: { limitSeconds?: number; intervalMs?: number }): DevnetMining;
