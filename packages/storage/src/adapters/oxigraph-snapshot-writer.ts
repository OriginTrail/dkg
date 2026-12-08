// SPDX-License-Identifier: Apache-2.0
import { mkdir, open, rename } from 'node:fs/promises';
import { dirname } from 'node:path';
import type oxigraph from 'oxigraph';
import { serializeOxigraphSnapshot } from './oxigraph-snapshot.js';

const MIN_DELAY_MS = 50;
const MAX_DELAY_MS = 5_000;

/** One owner of full-store snapshots, shared by background saves and explicit durability barriers. */
export class OxigraphSnapshotWriter {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private active: Promise<void> | undefined;
  private dirty = false;
  private lastCostMs = 0;
  private readonly fixedDelayMs: number | undefined;

  constructor(
    private readonly path: string,
    private readonly capture: () => readonly oxigraph.Quad[],
    fixedDelayMs?: number,
  ) {
    this.fixedDelayMs = typeof fixedDelayMs === 'number' && Number.isFinite(fixedDelayMs) && fixedDelayMs >= 0
      ? Math.floor(fixedDelayMs) : undefined;
  }

  /** The first dirty write arms a timer; later writes never postpone that deadline. */
  schedule(): void {
    this.dirty = true;
    this.arm();
  }

  private arm(): void {
    if (this.timer !== undefined || this.active || !this.dirty) return;
    // Aim for at most 20% snapshot duty time, until the five-second lag cap takes precedence.
    const delay = this.fixedDelayMs ?? Math.min(MAX_DELAY_MS, Math.max(MIN_DELAY_MS, this.lastCostMs * 4));
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.run().catch((error) => {
        console.error(`[OxigraphStore] background flush failed for ${this.path}: ${String(error)}. Next write or explicit flush will retry.`);
      });
    }, delay);
  }

  private cancelTimer(): void {
    if (this.timer === undefined) return;
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  /** Always capture again, including writes that deliberately deferred background persistence. */
  async flush(): Promise<void> {
    this.cancelTimer();
    // Draining a failed earlier save must not skip this barrier's final recovery attempt.
    while (this.active) { try { await this.active; } catch { /* The explicit save below owns the result. */ } }
    // Completion of an earlier snapshot may have armed a timer for writes after its capture.
    this.cancelTimer();
    await this.run();
  }

  private run(): Promise<void> {
    if (this.active) return this.active;
    const started = performance.now();
    let succeeded = false;
    this.active = this.write().then(() => { succeeded = true; }).finally(() => {
      this.lastCostMs = Math.max(0, performance.now() - started);
      this.active = undefined;
      // Writes made after capture must get another save even if no further write arrives.
      // On failure retain dirty state, but retry only on the next write/explicit barrier.
      if (succeeded) this.arm();
    });
    return this.active;
  }

  private async write(): Promise<void> {
    const directory = dirname(this.path);
    const temporary = `${this.path}.tmp`;
    try {
      await mkdir(directory, { recursive: true });
      // No await between clearing dirty and capture: later writes belong to the next snapshot.
      this.dirty = false;
      const quads = this.capture();
      const file = await open(temporary, 'w');
      try {
        for (const chunk of serializeOxigraphSnapshot(quads)) await file.writeFile(chunk, 'utf-8');
        await file.sync();
      } finally { await file.close(); }
      await rename(temporary, this.path);
      // Best-effort directory fsync, matching the existing persistence contract.
      try {
        const dir = await open(directory, 'r');
        try { await dir.sync(); } finally { await dir.close(); }
      } catch { /* The complete file was renamed; some platforms cannot sync a directory. */ }
    } catch (error) {
      this.dirty = true;
      console.error(`[OxigraphStore] flushNow failed for ${this.path}: ${String(error)}. Tmp file (${temporary}) may need cleanup.`);
      throw error instanceof Error ? error : new Error(`OxigraphStore flush failed: ${String(error)}`);
    }
  }
}
