import { isStorageHiddenGraph } from './graph-enumeration-visibility.js';

/** What was written while one full scan of the graph list ran. */
interface ScanOverlap {
  readonly graphs: Set<string>;
  /** A write did not name its graphs. */
  unknown: boolean;
}

/** How often a scan reads the graphs written meanwhile before it gives up. */
const MAX_SETTLE_ROUNDS = 10;

/**
 * Tells a full scan of the graph list which writes overlapped it. A scan can
 * take longer than the pause between two writes; one that starts over after
 * every overlap then never ends, and neither does whatever waits for the list.
 */
export class GraphScanOverlaps {
  private readonly open = new Set<ScanOverlap>();

  /** A write changed `graphs`, or graphs it does not name. */
  note(graphs?: readonly string[]): void {
    for (const overlap of this.open) {
      if (graphs === undefined) overlap.unknown = true;
      else for (const graph of graphs) overlap.graphs.add(graph);
    }
  }

  /**
   * Run `scan`. With `isPresent`, the graphs written meanwhile are then read on
   * their own until none is left. `settled` ends the watch and tells whether
   * `graphs` reflects every write noted so far: call it once, in the same
   * synchronous step that uses the list.
   */
  async read(
    scan: () => Promise<readonly string[]>,
    isPresent?: (graph: string) => Promise<boolean>,
  ): Promise<{ readonly graphs: Set<string>; readonly settled: () => boolean }> {
    const overlap: ScanOverlap = { graphs: new Set(), unknown: false };
    this.open.add(overlap);
    try {
      const visible = (graph: string) => Boolean(graph) && !isStorageHiddenGraph(graph);
      const graphs = new Set((await scan()).filter(visible));
      for (let round = 0; isPresent && round < MAX_SETTLE_ROUNDS && !overlap.unknown && overlap.graphs.size > 0; round += 1) {
        const written = [...overlap.graphs].filter(visible);
        overlap.graphs.clear();
        for (const graph of written) {
          if (await isPresent(graph)) graphs.add(graph);
          else graphs.delete(graph);
        }
      }
      return { graphs, settled: () => this.open.delete(overlap) && !overlap.unknown && overlap.graphs.size === 0 };
    } catch (error) {
      this.open.delete(overlap);
      throw error;
    }
  }
}
