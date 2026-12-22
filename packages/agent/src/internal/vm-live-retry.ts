// SPDX-License-Identifier: Apache-2.0
import type { VmDispatchSources } from './vm-reconcile-dispatch-work.js';
export interface VmNameRetryPolicy {
  clear(key: string): void;
  covered(key: string, error: unknown, discovery?: { block?: number }): boolean;
}

type LiveIntent =
  | { kind: 'event'; revision: number }
  | { kind: 'discovery'; revision: number; block?: number };

/** Per-graph retry policy. An active pass may resolve only the revision it claimed. */
export class VmLiveRetry {
  private revision = 0;
  private released = 0;
  private intent?: LiveIntent;
  private held = false;

  constructor(private readonly key: string, private readonly retain?: (key: string) => boolean,
    private readonly names?: VmNameRetryPolicy) {}

  private failure(error: unknown, claimed?: LiveIntent): 'covered-miss' | 'retain' | 'release' {
    if (this.names?.covered(this.key, error, claimed?.kind === 'discovery' ? claimed : undefined)) return 'covered-miss';
    return this.retain?.(this.key) ? 'retain' : 'release';
  }

  get blocked(): boolean { return this.held; }
  get pending(): boolean { return this.intent !== undefined; }
  get needed(): boolean { return this.pending || this.held; }
  forget(): void { this.intent = undefined; }
  resume(): void { this.held = false; }
  rebind(): void { this.released++; this.resume(); }

  observe(discovery?: { block?: number }): void {
    if (discovery && (this.intent?.kind === 'event' || (!this.intent && this.held))) return;
    if (discovery) this.names?.clear(this.key);
    this.intent = discovery
      ? { kind: 'discovery', revision: ++this.revision, block: discovery.block }
      : { kind: 'event', revision: ++this.revision };
  }

  claim(sources: VmDispatchSources) {
    if (sources.periodic) this.resume();
    if (sources.live && !this.intent) this.observe();
    const claimed = this.intent;
    const released = this.released;
    const owns = () => claimed && this.intent?.revision === claimed.revision;
    return {
      complete: (unfinished: boolean) => {
        this.names?.clear(this.key);
        this.resume();
        if (owns()) this.forget();
        // A fresh manual or sweep pass can itself create a live obligation.
        if (unfinished && !this.intent) this.observe();
      },
      fail: (error: unknown) => {
        const outcome = this.failure(error, claimed);
        if (owns() && outcome !== 'retain') this.forget();
        if (outcome === 'covered-miss') this.resume();
        else if (sources.automatic && released === this.released) this.held = true;
      },
    };
  }
}
