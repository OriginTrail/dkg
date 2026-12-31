#!/usr/bin/env node
/**
 * Executable for the `dkg-mcp` bin, `npx @origintrail-official/dkg-mcp`
 * and the `dist/index.js` path that MCP client templates launch. It always
 * starts the server. Code that wants `main()` without starting anything
 * imports the package root, which is `src/main.ts` (the umbrella
 * `dkg mcp serve` wrapper does this).
 *
 * There is deliberately no "am I the entry point?" check here: npm launches
 * bins through a symlink on Linux and macOS, and comparing `process.argv[1]`
 * with this file's path made those launches exit without starting.
 */
import { main } from './main.js';

main().catch((err: unknown) => {
  process.stderr.write(
    `[dkg-mcp] fatal: ${err instanceof Error ? err.stack ?? err.message : String(err)}\n`,
  );
  process.exit(1);
});
