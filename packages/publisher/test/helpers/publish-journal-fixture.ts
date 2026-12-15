import type { JournalEntry, PublishJournalStore } from '../../src/publish-journal.js';

/** Complete in-memory persistence, with explicit overrides for failures and gates. */
export function memoryPublishJournal(overrides: Partial<PublishJournalStore> = {}): PublishJournalStore {
  let entries: JournalEntry[] = [];
  return {
    load: async () => entries,
    save: async next => { entries = next; },
    ...overrides,
  };
}
