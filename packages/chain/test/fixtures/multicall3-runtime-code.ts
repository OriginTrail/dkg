// SPDX-License-Identifier: Apache-2.0

import { readFileSync } from 'node:fs';

/**
 * Runtime bytecode of Multicall3 (https://github.com/mds1/multicall, MIT
 * licence), as deployed at 0xcA11bde05977b3631167028862bE2a173976CA11 on the
 * chains that have it. A test fixture: it puts the contract the adapter
 * batches background reads through onto a local chain, and pins the code hash
 * the adapter checks before it uses that address. The code itself lies beside
 * this file, where scripts/lib/devnet-multicall3.mjs reads it, too.
 */
export const MULTICALL3_RUNTIME_CODE = readFileSync(
  new URL('./multicall3-runtime-code.txt', import.meta.url), 'utf8',
).replaceAll('\n', '');
