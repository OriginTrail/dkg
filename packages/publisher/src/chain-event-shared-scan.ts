import type { ChainEvent, EventFilter } from '@origintrail-official/dkg-chain';

const MAX_RETAINED_EVENTS = 256;
const MAX_RETAINED_BYTES = 1024 * 1024;

interface ScanSchedule { readonly eventTypes: readonly string[]; readonly cadenceMs: number }

function familyKey(schedule: ScanSchedule): string {
  return JSON.stringify([schedule.cadenceMs, schedule.eventTypes]);
}

/**
 * A poll-local shared scan for identical live-source filters. Each consumer
 * still owns dispatch, retry and cursor persistence. Index leases are kept
 * outside this owner: equal ranges do not prove equal index generations.
 *
 * Only a completely consumed scan can be reused. Dense or oversized ranges
 * keep streaming and are read independently by the next lane; nothing is
 * truncated and no unbounded event backlog is retained for a slow consumer.
 */
export class SharedChainEventScans {
  readonly #families = new Set<string>();
  readonly #completed = new Map<string, readonly ChainEvent[]>();
  #retainedEvents = 0;
  #retainedBytes = 0;

  constructor(
    private readonly scan: (filter: EventFilter) => AsyncIterable<ChainEvent>,
    schedules: readonly ScanSchedule[],
    private readonly sourceId: () => string | undefined,
  ) {
    const seen = new Set<string>();
    for (const schedule of schedules) {
      const key = familyKey(schedule);
      if (seen.has(key)) this.#families.add(key);
      seen.add(key);
    }
  }

  async *read(filter: EventFilter, cadenceMs: number): AsyncIterable<ChainEvent> {
    const family = familyKey({ eventTypes: filter.eventTypes, cadenceMs });
    const source = this.sourceId();
    if (source === undefined || !this.#families.has(family)) {
      yield* this.scan(filter);
      return;
    }
    const key = JSON.stringify([source, family, filter.fromBlock, filter.toBlock]);
    const completed = this.#completed.get(key);
    if (completed !== undefined) {
      for (const event of completed) {
        if (this.sourceId() !== source) throw new Error('Event scan source changed during shared dispatch');
        yield structuredClone(event);
      }
      if (this.sourceId() !== source) throw new Error('Event scan source changed during shared dispatch');
      return;
    }
    let captured: ChainEvent[] | undefined = [];
    let bytes = 0;
    for await (const event of this.scan(filter)) {
      if (captured !== undefined) {
        try {
          // Account for UTF-16 storage conservatively, including bigint fields.
          const size = JSON.stringify(event, (_key, value) => typeof value === 'bigint' ? String(value) : value).length * 2;
          if (this.#retainedEvents + captured.length >= MAX_RETAINED_EVENTS
            || this.#retainedBytes + bytes + size > MAX_RETAINED_BYTES) captured = undefined;
          else {
            // Snapshot before dispatch: one consumer must not edit a sibling's evidence.
            captured.push(structuredClone(event));
            bytes += size;
          }
        } catch {
          // Custom adapter values that cannot be cloned/encoded remain stream-only.
          captured = undefined;
        }
      }
      yield event;
    }
    // A scan or dispatch failure closes the generator before this commit.
    if (captured !== undefined && this.sourceId() === source) {
      this.#completed.set(key, captured);
      this.#retainedEvents += captured.length;
      this.#retainedBytes += bytes;
    }
  }
}
