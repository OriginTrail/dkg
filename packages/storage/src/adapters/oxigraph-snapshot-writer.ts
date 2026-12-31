// SPDX-License-Identifier: Apache-2.0
import { statSync } from 'node:fs';
import { mkdir, open, rename } from 'node:fs/promises';
import { dirname } from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';

const MIN_DELAY_MS = 50;
const MAX_DELAY_MS = 5_000;

/** One owner of full-store snapshots, shared by background saves and explicit durability barriers. */
export class OxigraphSnapshotWriter {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private active: Promise<void> | undefined;
  /** Changes wait for a background save. */
  private dirty = false;
  /** The store may differ from the file, also through changes that asked for no background save. */
  private unsaved: boolean;
  /** The file as loaded or last saved; undefined without one. */
  private saved: string | undefined;
  private reading: Promise<void> | undefined;
  private lastCostMs = 0;
  private readonly fixedDelayMs: number | undefined;

  constructor(
    private readonly path: string,
    /**
     * Reads the whole store. What it did not write to the open, empty file itself is returned.
     * `letReadsIn` runs waiting calls and answers whether the store is still unchanged.
     */
    private readonly capture: (fd: number, letReadsIn: () => Promise<boolean>) => Promise<Iterable<string>>,
    fixedDelayMs?: number,
  ) {
    this.fixedDelayMs = typeof fixedDelayMs === 'number' && Number.isFinite(fixedDelayMs) && fixedDelayMs >= 0
      ? Math.floor(fixedDelayMs) : undefined;
    // The store was just loaded from this file, if there is one.
    this.saved = this.fileNow();
    this.unsaved = this.saved === undefined;
  }

  /** Tells whether somebody else changed, replaced or removed the file. */
  private fileNow(): string | undefined {
    try {
      const { dev, ino, size, mtimeNs } = statSync(this.path, { bigint: true });
      return [dev, ino, size, mtimeNs].join(':');
    } catch { return undefined; }
  }

  /** Set while a save reads the store. Writes wait for it, reads need not. */
  get whileReading(): Promise<void> | undefined {
    return this.reading;
  }

  /** Call before every change of the store: a change that fails half way counts, too. */
  changing(): void {
    this.unsaved = true;
  }

  /** The first dirty write arms a timer; later writes never postpone that deadline. */
  schedule(): void {
    this.unsaved = true;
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

  /**
   * Save everything, including writes that deliberately deferred background
   * persistence. A file that already holds all of it is left alone.
   */
  async flush(): Promise<void> {
    this.cancelTimer();
    // Draining a failed earlier save must not skip this barrier's final recovery attempt.
    while (this.active) { try { await this.active; } catch { /* The explicit save below owns the result. */ } }
    if (!this.unsaved && this.saved !== undefined && this.fileNow() === this.saved) return;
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
      const file = await open(temporary, 'w');
      try {
        // No await between clearing these and capture: later writes belong to the next snapshot.
        this.dirty = false;
        this.unsaved = false;
        let read!: () => void;
        this.reading = new Promise((resolve) => { read = resolve; });
        let rest: Iterable<string>;
        try {
          rest = await this.capture(file.fd, async () => { await nextTurn(); return !this.unsaved; });
        } finally { this.reading = undefined; read(); }
        for (const chunk of rest) await file.writeFile(chunk, 'utf-8');
        await file.sync();
      } finally { await file.close(); }
      await rename(temporary, this.path);
      this.saved = this.fileNow();
      // Best-effort directory fsync, matching the existing persistence contract.
      try {
        const dir = await open(directory, 'r');
        try { await dir.sync(); } finally { await dir.close(); }
      } catch { /* The complete file was renamed; some platforms cannot sync a directory. */ }
    } catch (error) {
      this.dirty = true;
      this.unsaved = true;
      console.error(`[OxigraphStore] flushNow failed for ${this.path}: ${String(error)}. Tmp file (${temporary}) may need cleanup.`);
      throw error instanceof Error ? error : new Error(`OxigraphStore flush failed: ${String(error)}`);
    }
  }
}
