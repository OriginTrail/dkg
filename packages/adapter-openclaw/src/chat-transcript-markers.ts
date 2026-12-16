// SPDX-License-Identifier: Apache-2.0
// A transcript can contain direct turns from several agent stores. Keep each
// store's markers (including ordered counts) in its own durable cursor. Legacy
// keys are still validated against the daemon's default store.
const scoped = /^agent:0x[0-9a-f]{40}:(openclaw:transcript:.+)$/;

// Scoped markers exclude a direct turn from default-store replay even if
// the original agent store is now empty or unavailable.
export function isScopedMarkerCursor(key: string): boolean {
  return scoped.test(key);
}

export function markerCursor(base: string, owner?: string): string {
  if (!base || owner === undefined) return base;
  if (!/^0x[0-9a-f]{40}$/i.test(owner)) throw new Error("Invalid chat marker owner");
  return `agent:${owner.toLowerCase()}:${base}`;
}

export class TranscriptMarkers extends Map<string, Map<string, number>> {
  // Rebuilt by the same set() used on load, migration and rollback. Avoid
  // scanning all sessions on every transcript pair.
  private readonly byTranscript = new Map<string, Set<string>>();

  override set(key: string, markers: Map<string, number>): this {
    const base = scoped.exec(key)?.[1];
    if (base) {
      const keys = this.byTranscript.get(base) ?? new Set<string>();
      this.byTranscript.set(base, keys.add(key));
    }
    return super.set(key, markers);
  }

  override delete(key: string): boolean {
    const base = scoped.exec(key)?.[1];
    if (base) {
      const keys = this.byTranscript.get(base);
      keys?.delete(key);
      if (!keys?.size) this.byTranscript.delete(base);
    }
    return super.delete(key);
  }

  override clear(): void {
    this.byTranscript.clear();
    super.clear();
  }

  cursors(base?: string): string[] {
    return base ? [base, ...(this.byTranscript.get(base) ?? [])] : [];
  }
}
