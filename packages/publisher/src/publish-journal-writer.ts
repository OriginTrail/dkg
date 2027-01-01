import type { JournalEntry, PublishJournalStore } from './publish-journal.js';

/** Serial writes keep their failure visible to callers while allowing later retries. */
export class PublishJournalWriter {
  private queue: Promise<void> = Promise.resolve();
  constructor(private readonly journal: PublishJournalStore | undefined, private readonly onError: (error: unknown) => void) {}

  save(snapshot: () => JournalEntry[], committed?: () => void): Promise<void> {
    const journal = this.journal;
    if (!journal) { committed?.(); return Promise.resolve(); }
    // A waiting write observes only the last committed cleanup decisions.
    const write = this.queue.then(async () => {
      await journal.save(snapshot());
      committed?.();
    });
    this.queue = write.catch(this.onError);
    return write;
  }

  drain(): Promise<void> { return this.queue; }
}
