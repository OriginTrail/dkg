/** Stored shared content that is there and is not what its record names. A failed read is never one. */
export class WorkspaceSnapshotIntegrityError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = new.target.name;
  }
}

/** Invalid persisted snapshot content, independent of the publishing consumer. */
export class InvalidWorkspaceSnapshotError extends WorkspaceSnapshotIntegrityError {}

/** The text of a snapshot in the older JSON form. */
export function parseSnapshotJson(raw: string, ref: string): unknown {
  try {
    return JSON.parse(raw);
  } catch (cause) {
    throw new WorkspaceSnapshotIntegrityError(`Invalid shared-memory public snapshot blob ${ref}`, { cause });
  }
}
