import { NO_FUNDED_PUBLISHER_WALLET_CODE, messageIndicatesNoFundedPublisherWallet } from '@origintrail-official/dkg-core';
import { readPublishErrorFacts } from './async-lift-publish-result.js';

/**
 * #1867 — a DEFINITIVE pre-acceptance send failure: an error the chain node returns while
 * REJECTING the transaction before it is admitted to the mempool, so the tx provably never
 * propagated and can never be mined. Only such errors may short-circuit the write-ahead
 * `'broadcast'` recovery early-return into an immediate terminal failure. Every ambiguous
 * error — RPC timeouts, `replacement transaction underpriced`, nonce races, `already known`,
 * and reverts (post-mempool by definition) — MUST stay on the recovery track, or the #1851
 * write-ahead durability guarantee regresses and a double-submit becomes possible.
 *
 * CONSERVATIVE WHITELIST — only `insufficient funds` (plus the no-funded-wallet selection
 * failure, which is thrown pre-signing so no tx exists at all). A node rejects a tx it cannot
 * afford (gas * price + value) at `eth_sendRawTransaction` submission, before the tx enters
 * the mempool; this reject is never emitted after admission. `nonce` and `tx reverted` are
 * deliberately EXCLUDED: a nonce error can follow a competing tx already propagating, and a
 * revert means the tx was mined. Widen only with a per-error pre-mempool proof.
 *
 * ONE ENDPOINT'S REFUSAL SPEAKS FOR EVERY ATTEMPT ONLY BECAUSE THE ADAPTER SAYS SO: an endpoint can
 * accept a transaction and lose its answer, and the next one can still refuse the same bytes. The
 * chain adapter's broadcast therefore surfaces a refusal only when no earlier attempt at that signed
 * transaction may have been accepted, and reports an unknown outcome otherwise (#3591).
 *
 * REVERTS ARE NEVER PRE-ACCEPTANCE: a `revert`/`reverted` message means the tx was mined
 * (post-mempool), so it is excluded even when its (caller-controlled) revert string contains
 * "insufficient funds". This keeps ALL reverts uniformly on the recovery track — consistent
 * with the plain-revert handling elsewhere — and confines the whitelist to node-level
 * pre-send rejects. go-ethereum's balance pre-check (`insufficient funds for gas * price +
 * value`) contains no "revert", so the narrowing loses no genuine pre-acceptance case.
 *
 * DECISION vs MECHANICS: the throw-safe extraction of code+message is shared with
 * `mapPublishExceptionToLiftJobFailure` (`readPublishErrorFacts`), but this predicate's
 * classification policy is deliberately SEPARATE and narrower — it must never track the
 * mapper's broader signals, or a future mapper code could silently widen this whitelist and
 * re-open the #1851 double-submit hole. The invariant that every whitelisted error maps to a
 * terminal `insufficient_funds` from 'broadcast' is pinned by test, not by shared code.
 *
 * THROW-SAFE via `readPublishErrorFacts`: this runs on the double-submit safety path — if it
 * threw, the caller would never reach the ambiguous-recovery branch and the error would
 * strand off recovery. An unstringifiable value / throwing `.code` accessor / Proxy yields
 * empty facts → classified non-definitive → stays on recovery.
 */
export function isDefinitivePreAcceptanceSendFailure(error: unknown): boolean {
  const { code, lowerMessage } = readPublishErrorFacts(error);
  if (code === NO_FUNDED_PUBLISHER_WALLET_CODE) return true;
  if (messageIndicatesNoFundedPublisherWallet(lowerMessage)) return true;
  if (lowerMessage.includes('revert')) return false;
  return lowerMessage.includes('insufficient funds');
}

