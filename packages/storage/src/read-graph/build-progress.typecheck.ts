// SPDX-License-Identifier: Apache-2.0
// Checked by the storage TypeScript build. No runtime calls or imports.
import type {
  ReadGraphBuildProgress,
  StoredReadGraphBuildProgress,
  readGraphBuildProgressUpdate,
  resumableReadGraphBuildProgress,
} from './build-progress.js';

type Writer = Parameters<typeof readGraphBuildProgressUpdate>[2];
type Reader = Parameters<typeof resumableReadGraphBuildProgress>[0];
type Resumed = NonNullable<ReturnType<typeof resumableReadGraphBuildProgress>>;
type Accepts<Input, Value> = [Value] extends [Input] ? true : false;
type Assert<T extends true> = T;

export type BuildProgressContract = [
  Assert<Accepts<Writer, StoredReadGraphBuildProgress> extends false ? true : false>,
  Assert<Accepts<Reader, ReadGraphBuildProgress> extends false ? true : false>,
  Assert<Accepts<Reader, StoredReadGraphBuildProgress>>,
  Assert<Accepts<Writer, Resumed>>,
];
