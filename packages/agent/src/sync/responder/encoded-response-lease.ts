import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import type { ExactAssetEncodedExportLease } from './exact-asset-export-cache.js';

/** Not at this moment, so the next check asks again. Or finished. Or started, with the I/O that still goes on. */
export type Publication = 'later' | 'done' | { readonly pending: Promise<void> };

/** Own validation, one-time publication, and response fencing through physical I/O. */
export function createEncodedResponseLease(
  value: Omit<ExactAssetEncodedExportLease, 'assertCurrent' | 'release'>,
  ownership: { assertCurrent(): Promise<void>; release(): void; tryPublish?(): Publication },
  errors: { changed(): Error; invalid(): Error },
): ExactAssetEncodedExportLease {
  const metadataDigest = bytesToHex(sha256(value.metadata)), bodyDigest = bytesToHex(sha256(value.body));
  let released = false, ownerReleased = false, activeFences = 0;
  let publication: Exclude<Publication, 'later'> | undefined;
  const releaseOwner = () => {
    if (released && activeFences === 0 && !ownerReleased) {
      ownerReleased = true; ownership.release();
    }
  };
  const checkBytes = () => {
    if (released) throw errors.changed();
    if (bytesToHex(sha256(value.metadata)) !== metadataDigest || bytesToHex(sha256(value.body)) !== bodyDigest) throw errors.invalid();
  };
  const validate = async () => {
    if (released) throw errors.changed();
    await ownership.assertCurrent(); checkBytes();
  };
  return Object.freeze({ ...value,
    async assertCurrent() {
      activeFences++;
      try {
        await validate();
        if (!ownership.tryPublish) return;
        checkBytes();
        if (!publication) {
          // Invoke synchronously so the publisher copies verified bytes before yielding.
          let attempt: Publication;
          try { attempt = ownership.tryPublish(); }
          catch (error) { attempt = { pending: Promise.reject(error) }; }
          if (attempt === 'later') return;
          publication = attempt;
        }
        // Only asynchronous persistence adds a physical I/O boundary.
        if (publication !== 'done') { await publication.pending; await validate(); }
        checkBytes();
      } finally { activeFences--; releaseOwner(); }
    },
    release() { released = true; releaseOwner(); },
  });
}
