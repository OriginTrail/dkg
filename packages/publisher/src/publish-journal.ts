import { writeFile, readFile, rename, unlink, mkdir } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { randomBytes } from 'node:crypto';

export interface JournalEntry {
  ual: string;
  contextGraphId: string;
  expectedPublisherAddress: string;
  /** Hex-encoded merkle root */
  expectedMerkleRoot: string;
  /** Stringified bigint */
  expectedStartKAId: string;
  /** Stringified bigint */
  expectedEndKAId: string;
  expectedChainId: string;
  /** Root entity IRIs from the KA manifest, used for cleanup on expiry */
  rootEntities?: string[];
  /** Complete V2 graph scope for rootless tentative cleanup after restart. */
  contentScopeVersion?: number;
  assertionVersion?: string;
  subGraphName?: string;
  createdAt: number;
  cleanupStarted?: boolean;
  /** Verified receipt height; absent legacy entries require a safe historical scan. */
  confirmationBlockLowerBound?: number;
  confirmationBoundEvidence?: 'canonical-transaction-v1' | 'canonical-transaction-v2';
  confirmationTransactionHash?: string;
  confirmationBlockHash?: string;
  /** Expiry waits for the interrupted confirmation scan, including across restart. */
  awaitingConfirmationRecovery?: boolean;
}

/** Persistence contract consumed by publish recovery. */
export interface PublishJournalStore {
  load(): Promise<JournalEntry[]>;
  save(entries: JournalEntry[]): Promise<void>;
}

const JOURNAL_FILENAME = 'pending-publishes.json';

/**
 * Lightweight file-backed journal for pending publish entries.
 * Survives process restarts so tentative data in the triple store
 * can still be matched against incoming chain confirmation events.
 *
 * Uses atomic writes (temp file + rename) to avoid corruption.
 */
export class PublishJournal implements PublishJournalStore {
  private readonly filePath: string;

  constructor(dataDir: string) {
    this.filePath = join(dataDir, JOURNAL_FILENAME);
  }

  async save(entries: JournalEntry[]): Promise<void> {
    const dir = dirname(this.filePath);
    await mkdir(dir, { recursive: true });

    const tmp = this.filePath + '.tmp.' + randomBytes(4).toString('hex');
    const json = JSON.stringify(entries, null, 2);
    await writeFile(tmp, json, 'utf-8');
    await rename(tmp, this.filePath);
  }

  async load(): Promise<JournalEntry[]> {
    try {
      const raw = await readFile(this.filePath, 'utf-8');
      return JSON.parse(raw) as JournalEntry[];
    } catch (err: unknown) {
      if (err instanceof Error && 'code' in err && (err as NodeJS.ErrnoException).code === 'ENOENT') {
        return [];
      }
      throw err;
    }
  }

  async clear(): Promise<void> {
    try {
      await unlink(this.filePath);
    } catch (err: unknown) {
      if (err instanceof Error && 'code' in err && (err as NodeJS.ErrnoException).code === 'ENOENT') {
        return;
      }
      throw err;
    }
  }
}
