// SPDX-License-Identifier: Apache-2.0
import type { SyncNotServable } from '../not-servable.js';

/** A refusal on a resolved page result requires an accepted incomplete prefix. */
export type SyncFetchHoldOutcome =
  | { readonly completed: boolean; readonly refusal?: never; readonly resumeUntil?: never }
  | { readonly completed: false; readonly timedOut: true; readonly localYield?: never; readonly refusal: SyncNotServable; readonly resumeUntil?: number };
