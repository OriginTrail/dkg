// SPDX-License-Identifier: Apache-2.0
// A transcript can contain direct turns from several agent stores. Keep each
// store's markers (including ordered counts) in its own durable cursor. Legacy
// keys are still validated against the daemon's default store.
const scoped = /^agent:(0x[0-9a-f]{40}):(openclaw:transcript:.+)$/;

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
    const base = scoped.exec(key)?.[2];
    if (base) {
      const keys = this.byTranscript.get(base) ?? new Set<string>();
      this.byTranscript.set(base, keys.add(key));
    }
    return super.set(key, markers);
  }

  override delete(key: string): boolean {
    const base = scoped.exec(key)?.[2];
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

  async validateOwners(
    base: string | undefined,
    untrusted: ReadonlySet<string>,
    probe: (address: string) => Promise<{ hasAnyChatTurnData: boolean }>,
    trust: (key: string) => void,
  ): Promise<void> {
    if (!base) return;
    for (const key of this.byTranscript.get(base) ?? []) {
      const owner = scoped.exec(key)?.[1];
      if (!owner || !untrusted.has(key)) continue;
      const status = await probe(owner);
      // A missing agent store does not authorize copying its transcript to
      // the default store. Keep its marker untrusted for the next probe.
      if (status.hasAnyChatTurnData) trust(key);
    }
  }
}
