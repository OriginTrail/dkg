/** How far down a chain of causes we look. Real chains are three or four deep. */
const MAX_CAUSES = 8;
/** SQLite's result code for a full disk; extended codes keep it in their low byte. */
const SQLITE_FULL = 13;
/**
 * The words of the system and of SQLite. An error that crossed a process, such as the answer of a
 * separate store server, has only its text left.
 */
const DISK_FULL_TEXT = /\bENOSPC\b|\bno space left on device\b|\bdatabase or disk is full\b/i;

const SHORTAGE_TEXT = Object.freeze({
  DISK_FULL: "the node's disk is full",
  // The snapshot store's own refusal, while there is still some room (docs/use-dkg/swm-public-snapshot-gc.md).
  SNAPSHOT_STORAGE_CAPACITY: 'the node has less free disk space than it keeps in reserve',
} as const);

/** Why the node could not store something: a closed set, safe to log and to answer. */
export type StorageShortageCode = keyof typeof SHORTAGE_TEXT;

/** For a code read back from a stored job: only a known one is shown. */
export function isStorageShortageCode(value: unknown): value is StorageShortageCode {
  return typeof value === 'string' && Object.hasOwn(SHORTAGE_TEXT, value);
}

function saysDiskFull(error: object): boolean {
  const code: unknown = Reflect.get(error, 'code');
  if (code === 'ENOSPC' || code === 'SQLITE_FULL') return true;
  const errcode: unknown = Reflect.get(error, 'errcode');
  if (code === 'ERR_SQLITE_ERROR' && typeof errcode === 'number' && (errcode & 255) === SQLITE_FULL) return true;
  const message: unknown = Reflect.get(error, 'message');
  return typeof message === 'string' && DISK_FULL_TEXT.test(message);
}

/** The lack of room behind an error or one of its causes, or `undefined` when it has another reason. */
export function storageShortageCode(error: unknown): StorageShortageCode | undefined {
  try {
    let current = error;
    for (let depth = 0; depth < MAX_CAUSES; depth++) {
      if (typeof current !== 'object' || current === null) return undefined;
      if (Reflect.get(current, 'code') === 'SNAPSHOT_STORAGE_CAPACITY') return 'SNAPSHOT_STORAGE_CAPACITY';
      if (saysDiskFull(current)) return 'DISK_FULL';
      current = Reflect.get(current, 'cause');
    }
  } catch {
    // An error that cannot be read has no reason we could name.
  }
  return undefined;
}

/**
 * Add the reason to a text that hides the error behind it. Only our own words are added: the error's
 * message can hold a path or a store address.
 */
export function withStorageShortage(text: string, code: StorageShortageCode | undefined): string {
  return code === undefined ? text : `${text}: ${SHORTAGE_TEXT[code]}`;
}
