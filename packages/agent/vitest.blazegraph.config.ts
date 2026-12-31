import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    allowOnly: false,
    include: [
      'test-live/**/*.blazegraph.test.ts',
      // These run on Oxigraph in the unit lane and here once more on Blazegraph.
      'test/large-asset-pages.test.ts',
      'test/sync-responder-page-ends.test.ts',
      'test/sync-responder-cut-answers.test.ts',
      'test/context-graph-lifecycle-cache.test.ts',
      'test/sync-responder-many-shares.test.ts',
      'test/sync-responder-name-owner.test.ts',
      'test/fresh-swm-data.test.ts',
      'test/storage-ack-copy-cleanup-writer.test.ts',
      'test/swm-expiry-in-use.test.ts',
      'test/listed-copy-content-is-back.test.ts',
      'test/discovery-peer-pagination.test.ts',
      'test/rfc64-listed-copy-registration.test.ts',
      'test/storage-ack-retention-target.test.ts',
      'test/share-beside-open-publish.test.ts',
      'test/clear-beside-open-publish.test.ts',
      'test/share-text-forms.test.ts',
      'test/share-text-round-trip.test.ts',
      'test/share-the-store-refuses.test.ts',
      'test/share-arrives-once.test.ts',
      'test/unconfirmed-publish-records.test.ts',
      'test/member-proven-shares.test.ts',
      'test/member-shares-in-parts.test.ts',
      'test/member-shares-with-letters.test.ts',
    ],
    env: { DKG_REQUIRE_BLAZEGRAPH: '1' },
    testTimeout: 30_000,
    maxWorkers: 1,
  },
});
