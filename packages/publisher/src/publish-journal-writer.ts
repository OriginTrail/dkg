import type { JournalEntry, PublishJournalStore } from './publish-journal.js';

/** Serial writes keep their failure visible to callers while allowing later retries. */
export class PublishJournalWriter {
  private queue: Promise<void> = Promise.resolve();
  constructor(private readonly journal: PublishJournalStore | undefined, private readonly onError: (error: unknown) => void) {}

  save(entries: JournalEntry[]): Promise<void> {
    const journal = this.journal;
    if (!journal) return Promise.resolve();
    const write = this.queue.then(() => journal.save(entries));
    this.queue = write.catch(this.onError);
    return write;
  }

  drain(): Promise<void> { return this.queue; }
}
