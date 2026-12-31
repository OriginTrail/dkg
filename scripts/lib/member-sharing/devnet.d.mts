// The types of what the devnet suites use of devnet.mjs, for pnpm typecheck:devnet:suites.
export interface Devnet {
  readonly dir: string;
  /** The size of a node's daemon.log, 0 without one. */
  logSize(node: number): number;
  /** What the node wrote to its daemon.log after this offset. */
  logSince(node: number, offset: number): string;
}
export function openDevnet(options: { repoRoot: string; dir: string; apiPortBase: number; libp2pPortBase: number; adminToken?: string }): Devnet;
