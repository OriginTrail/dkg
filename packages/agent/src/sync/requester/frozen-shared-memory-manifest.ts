import type { Quad } from '@origintrail-official/dkg-storage';
import type { SyncPageResult } from './page-fetch.js';

interface ManifestScope {
  readonly peerId: string;
  readonly contextGraphId: string;
  readonly includeRootScope: boolean;
  readonly mode: 'ordinary' | 'selected-recovery';
  readonly authoritySignal?: AbortSignal;
}
interface ManifestPages { readonly metadata: SyncPageResult; readonly data: SyncPageResult }
interface RetainedManifest extends ManifestPages {
  readonly authoritySignal?: AbortSignal;
  readonly expiresAt: number;
  readonly bytes: number;
}
const keyOf = (scope: ManifestScope) => JSON.stringify([
  scope.peerId, scope.contextGraphId, scope.includeRootScope, scope.mode,
]);
const copyQuads = (quads: readonly Quad[]) => quads.map(quad => ({ ...quad }));
const copyPage = (page: SyncPageResult): SyncPageResult => ({
  ...page, quads: copyQuads(page.quads),
  ...(page.quadRawOffsets ? { quadRawOffsets: [...page.quadRawOffsets] } : {}),
  bytesReceived: 0, decodedBytesReceived: 0,
});

/** One bounded catch-up run retains complete manifests, never a resumed suffix. */
export class FrozenSharedMemoryManifestRun {
  readonly #entries = new Map<string, RetainedManifest>();
  #bytes = 0;
  #closed = false;
  constructor(private readonly limits = { maxBytes: 8 * 1024 * 1024, maxQuads: 65_536, maxEntries: 16, ttlMs: 60_000 },
    private readonly now = () => Date.now()) {}

  close(): void { this.#closed = true; this.#entries.clear(); this.#bytes = 0; }
  forget(scope: ManifestScope): void {
    const key = keyOf(scope); const previous = this.#entries.get(key);
    if (previous) { this.#bytes -= previous.bytes; this.#entries.delete(key); }
  }
  read(scope: ManifestScope): ManifestPages | undefined {
    const entry = this.#entries.get(keyOf(scope));
    if (this.#closed || !entry) return;
    if (entry.expiresAt <= this.now() || entry.authoritySignal?.aborted
      || entry.authoritySignal !== scope.authoritySignal) { this.forget(scope); return; }
    return { metadata: copyPage(entry.metadata), data: copyPage(entry.data) };
  }
  remember(scope: ManifestScope, pages: ManifestPages, metadataCompleteFromZero: boolean): void {
    if (this.#closed || scope.authoritySignal?.aborted) return;
    const { metadata, data } = pages;
    if (!metadataCompleteFromZero || !metadata.completed || metadata.timedOut
      || !data.completed || data.timedOut || data.resumedFromOffset !== 0) return;
    if (metadata.quads.length + data.quads.length > this.limits.maxQuads) return;
    // Conservative UTF-16 payload and per-row overhead bound; no serialization copy.
    let bytes = 0;
    for (const page of [metadata, data]) for (const quad of page.quads) {
      bytes += 128 + 2 * (quad.subject.length + quad.predicate.length + quad.object.length + quad.graph.length);
      if (bytes > this.limits.maxBytes) return;
    }
    this.forget(scope);
    for (const [key, entry] of this.#entries) {
      if (entry.expiresAt <= this.now() || this.#entries.size >= this.limits.maxEntries
        || this.#bytes + bytes > this.limits.maxBytes) {
        this.#bytes -= entry.bytes; this.#entries.delete(key);
      }
    }
    if (this.limits.maxEntries <= 0) return;
    this.#entries.set(keyOf(scope), { metadata: copyPage(metadata), data: copyPage(data),
      authoritySignal: scope.authoritySignal, expiresAt: this.now() + this.limits.ttlMs, bytes });
    this.#bytes += bytes;
  }
}
