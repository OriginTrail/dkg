import { coverageForPackage } from '../../vitest.coverage';
import { defineConfig } from 'vitest/config';

/**
 * Local test config for @origintrail-official/dkg-mcp.
 *
 * Wave-3 (#23) re-introduces unit-test fixtures for the post-wave-2 tool
 * surface (assertion CRUD quintet, memory-search trust ranking, query
 * schema migration, and the 9 wave-2 P0/P1/P2 adds). The four V9-era
 * test files that wave-2's drop deleted were pinning now-removed
 * surfaces (`dkg_annotate_turn` / `dkg_search` strings, the helpers in
 * the dropped `tools/annotations.ts`); fixtures are shaped against the
 * canonical V10 SKILL.md surface instead.
 */
export default defineConfig({
  test: {
    allowOnly: false,
    // In CI twelve packages share one machine: a test of 2 s can take more than the usual 5 s there.
    testTimeout: 30_000,
    coverage: coverageForPackage('mcp-dkg'),
    include: ['test/**/*.test.ts'],
    // Compile-time contract assertions (@ts-expect-error) live in test-d/ and
    // run through tsc here — the ordinary transform strips types, so a
    // @ts-expect-error in a runtime test file proves nothing.
    typecheck: {
      enabled: true,
      include: ['test-d/**/*.test-d.ts'],
      tsconfig: './tsconfig.typetest.json',
    },
  },
});
