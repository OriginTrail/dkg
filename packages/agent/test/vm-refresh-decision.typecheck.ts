// SPDX-License-Identifier: Apache-2.0
import type { VmRefreshAttempt, VmRefreshQueue } from '../src/vm-refresh.js';

declare function attempt(result: VmRefreshAttempt): void;
declare function settle(decision: Parameters<VmRefreshQueue['settle']>[1]): void;

attempt({ outcome: 'current', detail: 'already held' });
settle({ outcome: 'retry', retryReason: 'timeout' });
// @ts-expect-error Every retry producer names its reason.
attempt({ outcome: 'retry', detail: 'unavailable' });
// @ts-expect-error The queue cannot manufacture a missing classification.
settle({ outcome: 'retry' });
// @ts-expect-error Settled targets cannot have retry reasons.
settle({ outcome: 'refreshed', retryReason: 'failed' });
