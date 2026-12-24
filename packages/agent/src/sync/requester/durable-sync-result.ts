import type { InitializedDurableSyncResult } from '../durable-progress.js';
import type { ExactAssetResponderCapability, ExactDurableFetchDisposition, ExactExchangeInterruption } from './exact-durable-fetch.js';

export interface DetailedDurableSyncResult {
  /** Assets whose normal atomic materialization completed, including a partial exact run. */
  readonly committedExactAssetUals?: readonly string[];
  readonly result: InitializedDurableSyncResult;
  /** Present only when this physical run used an exact-asset filter. */
  readonly exactFetchDisposition?: ExactDurableFetchDisposition;
  /** Present when a clean legacy response proved the exact filter was ignored. */
  readonly exactResponderCapability?: ExactAssetResponderCapability;
  /** Present when an exact exchange stopped early after the responder had begun to answer it. */
  readonly exactExchangeInterruption?: ExactExchangeInterruption;
}
