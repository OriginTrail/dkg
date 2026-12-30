// SPDX-License-Identifier: Apache-2.0
// pnpm --dir packages/storage exec tsc --noEmit --strict --skipLibCheck --target ES2022 --module NodeNext test/fixtures/read-graph-build-progress.types.ts
import {
  readGraphBuildProgressUpdate,
  resumableReadGraphBuildProgress,
  type ReadGraphBuildProgress,
  type StoredReadGraphBuildProgress,
} from '../../src/read-graph/build-progress.js';

declare const stored: StoredReadGraphBuildProgress;
declare const live: ReadGraphBuildProgress;
declare const inputs: Parameters<typeof resumableReadGraphBuildProgress>;
const [, previous, started, membership, versions] = inputs;

// @ts-expect-error Persisted journal evidence cannot be carried into a new write.
readGraphBuildProgressUpdate(started.readGraph, started.state, stored, []);
// @ts-expect-error A live cursor has no evidence of the prior process's journals.
resumableReadGraphBuildProgress(live, previous, started, membership, versions);

const resumed = resumableReadGraphBuildProgress(stored, previous, started, membership, versions);
if (resumed) readGraphBuildProgressUpdate(started.readGraph, started.state, resumed, []);
