// Only the places where a node takes a received copy in as its own may rewrite
// it to the form the triple store returns. A check of a hash against bytes as
// given (a peer's advertised digest, a stored snapshot) must hash them
// untouched, so every user of the rewrite is pinned here and adding one is a
// reviewed change.
export const INCOMING_COPY_ALLOWED_USERS = Object.freeze({
  canonicalizeRdfObjectTerm: Object.freeze([
    'packages/publisher/src/incoming-public-copy.ts',
    // Kafka compares its submitted private RDF values with native sealed
    // readback; broker bytes/digests and advertised assertion hashes stay raw.
    'packages/kafka-source/src/asset.mjs',
    // The author's seal commits to the terms as the author's store returns them,
    // and the message carries them escaped. The Merkle root for that one check is
    // computed in memory; the parsed rows stay as they came.
    'packages/publisher/src/share-author-proof.ts',
    // Compares content with a digest on record in the texts that stores give for
    // it, in memory; the rows as given are always compared first.
    'packages/publisher/src/public-rows-text-forms.ts',
    // The author's statement names the digest of the terms as a store returns
    // them, whichever store its author has. That digest is computed in memory to
    // sign, to check and to name it beside the signature; the rows stay as they came.
    'packages/publisher/src/share-author-statement.ts',
    'packages/rdf-utils/src/index.ts',
    // Read-graph registry recognition compares the literals a write names with
    // the registry facts the store returns, in memory; it hashes nothing and
    // writes nothing in the rewritten form.
    'packages/storage/src/read-graph/registry-recognition.ts',
  ]),
  acceptIncomingPublicQuads: Object.freeze([
    'packages/agent/src/gossip-publish-handler.ts',
    'packages/publisher/src/graph-scoped-ack-persistence.ts',
    'packages/publisher/src/incoming-public-copy.ts',
    'packages/publisher/src/index.ts',
    'packages/publisher/src/workspace-handler.ts',
  ]),
});

export function isPackageSourceFile(file) {
  return /^packages\/[^/]+\/src\/.+\.[cm]?[jt]sx?$/.test(file);
}

/** One message per source file that uses a pinned symbol without being pinned, or no longer uses it. */
export function findIncomingCopyBoundaryViolations(files, allowed = INCOMING_COPY_ALLOWED_USERS) {
  const violations = [];
  for (const [symbol, pinned] of Object.entries(allowed)) {
    const users = files
      .filter(({ path, text }) => isPackageSourceFile(path) && text.includes(symbol))
      .map(({ path }) => path);
    for (const user of users) {
      if (!pinned.includes(user)) {
        violations.push(`${user}: uses ${symbol}, which only ${pinned.join(', ')} may use`);
      }
    }
    for (const expected of pinned) {
      if (!users.includes(expected)) {
        violations.push(
          `${expected}: no longer uses ${symbol}; remove it from the allowlist in `
            + 'scripts/lib/incoming-copy-boundary.mjs',
        );
      }
    }
  }
  return violations;
}
