/** A lane still behind this long after its first page is far behind, and its speed is known. */
const FAR_BEHIND_AFTER_MS = 30_000;

/**
 * What one lane tells the person running the node while it catches up with the
 * chain: one line once it is far behind, and one when it has caught up.
 */
export class ChainEventLaneCatchUp {
  private since?: { readonly atMs: number; readonly blocksBehind: number };
  private told = false;

  /** Call after every page. Returns the line to log, when there is one. */
  afterPage(blocksBehind: number, nowMs: number): string | undefined {
    if (blocksBehind <= 0) {
      const { told } = this;
      this.since = undefined;
      this.told = false;
      return told ? 'has caught up with the chain' : undefined;
    }
    this.since ??= { atMs: nowMs, blocksBehind };
    const elapsedMs = nowMs - this.since.atMs;
    const blocksGained = this.since.blocksBehind - blocksBehind;
    if (this.told || elapsedMs < FAR_BEHIND_AFTER_MS || blocksGained <= 0) return undefined;
    this.told = true;
    const minutesLeft = Math.ceil((blocksBehind * elapsedMs) / blocksGained / 60_000);
    return `is ${blocksBehind} blocks behind the chain and catches up in about ${minutesLeft} min; `
      + 'until then it learns of new events late';
  }
}
