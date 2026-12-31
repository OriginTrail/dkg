// The types of what the devnet suites use of temporary-edges.mjs, for pnpm typecheck:devnet:suites.
import type { Devnet } from './devnet.mjs';

export const NODE_CANDIDATES: number[];
export interface TemporaryNodeRecord {
  number: number;
  role: string;
  label: string;
  subject: string;
  overrides: Record<string, unknown>;
  env: Record<string, string | undefined>;
}
export class TemporaryEdges {
  constructor(devnet: Devnet, options: { stamp: string; log: { say(text: string): void; note(text: string): void } });
  get markName(): string;
  reclaimLeftovers(): void;
  /** Why the number can't be used, or null. */
  slotTaken(number: number): string | null;
  claims(node: { number: number }): boolean;
  /** What is left behind, or null when the node and its folder are gone. */
  removeOwnNode(number: number): string | null;
  start(node: TemporaryNodeRecord): Promise<void>;
  stop(node: { number: number }): Promise<void>;
  /** Also starts one that was stopped, with the record's environment. */
  restart(node: TemporaryNodeRecord): Promise<void>;
}
