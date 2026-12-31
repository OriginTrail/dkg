// The Playground's access key and what a failed call means. The gateway
// takes access keys only, so on the first call the page makes one for itself
// with `POST /keys` (the node-admin token's) and keeps its secret in memory,
// never in storage; the node's own token never goes to the gateway, and one
// playground key per browser is live. A failed call was refused before any
// seller was called (nothing charged), the gateway was too busy (try again),
// or its outcome is open.
import { copy, type CopyKey } from '../../copy.generated.js';
import { isMarketplaceError, marketplaceApi } from '../../api/client.js';
import { describeError } from '../../shared.js';

/**
 * The playground's key: in this page's memory only, good for an hour, with
 * the budget it was made with (wei), and `spent` once the gateway refused a
 * call as past that budget.
 */
export interface PageKey { secret: string; keyId: string; expiresAt: number; budget: string; spent: boolean }
let pageKey: PageKey | null = null;
/** The key on its way, while one is made: every send, from any mount of the playground, waits for it. */
let making: Promise<PageKey> | null = null;
/** Bumped when the page forgets its key: a key made before then is not taken up. */
let generation = 0;
const KEY_LIFETIME_SECONDS = 3_600;

/**
 * The keyId of the last playground key this browser made, never its secret:
 * the next key revokes it, so at most one playground key per browser is live.
 */
export const PLAYGROUND_KEY_STORAGE = 'dkg-marketplace-playground-key';
/** A key's id: 16 hex digits after the prefix, as a node makes them since 10.1.x, or 8, as 10.1.0 made them. */
const KEY_ID_RE = /^dkgmk_(?:[0-9a-f]{16}|[0-9a-f]{8})$/;

function lastKeyId(): string | null {
  try {
    const v = localStorage.getItem(PLAYGROUND_KEY_STORAGE);
    return v && KEY_ID_RE.test(v) ? v : null;
  } catch {
    return null;
  }
}

function rememberKeyId(keyId: string): void {
  try { localStorage.setItem(PLAYGROUND_KEY_STORAGE, keyId); } catch { /* storage unavailable: the key still expires within the hour */ }
}

/** Forget the page's key, and any on its way, as a new page does (tests). */
export function forgetPlaygroundKey(): void {
  generation += 1;
  pageKey = null;
  making = null;
}

/** The gateway no longer takes `keyId`: the next send makes a new key, unless another send already did. */
export function dropPlaygroundKey(keyId: string): void { if (pageKey?.keyId === keyId) pageKey = null; }

/** The key's budget ran out: the next send makes a new one, from the subscription as it is then. */
export function spendPlaygroundKey(): void { if (pageKey) pageKey = { ...pageKey, spent: true }; }

/** Revoke the key made before, then make the page's key with `budget`. */
async function makePageKey(budget: string, gen: number): Promise<PageKey> {
  const now = Math.floor(Date.now() / 1000);
  const previous = pageKey?.keyId ?? lastKeyId();
  pageKey = null;
  if (previous) await marketplaceApi.revokeKey(previous).catch(() => undefined);
  const made = await marketplaceApi.makeKey({ label: copy('play.key.label'), budget, services: null, rps: 2, expiresAt: now + KEY_LIFETIME_SECONDS });
  const key: PageKey = { secret: made.secret, keyId: made.keyId, expiresAt: made.expiresAt ?? now + KEY_LIFETIME_SECONDS, budget, spent: false };
  if (gen === generation) {
    pageKey = key;
    rememberKeyId(key.keyId);
  }
  return key;
}

/**
 * The page's key, made on the first send with `budget`, this epoch's
 * subscription value, and made again once it expires, once its budget is
 * spent, or once the subscription funds more than it was made with. One key
 * is made at a time, whichever mount of the playground asks: a send while one
 * is on its way waits for it, then takes it if it fits, or replaces it. The
 * key made before, by this page or an earlier one in this browser, is revoked
 * first; a revoke that fails (that key expired, or was revoked elsewhere)
 * does not stop the new one. So one playground key is live, and it is the one
 * remembered.
 */
export async function playgroundKey(budget: string): Promise<PageKey> {
  while (making) await making.catch(() => undefined);
  const now = Math.floor(Date.now() / 1000);
  if (pageKey && !pageKey.spent && pageKey.expiresAt - 60 > now && BigInt(pageKey.budget) >= BigInt(budget)) return pageKey;
  const made: Promise<PageKey> = makePageKey(budget, generation).finally(() => { if (making === made) making = null; });
  making = made;
  return made;
}

export const KEY_GONE = new Set(['missing_key', 'unknown_key', 'revoked_key', 'expired_key']);

/**
 * The gateway's refusals given before it calls a seller: the caller's key,
 * rate and services, the request, the epoch, the subscription and its budget,
 * a seller to route to, the session key and the key's budget; and a call too
 * long for the model, which its backend refused unserved. Nothing was
 * charged for these. Any other failure of a call that went out (no answer, an
 * answer that cannot be read, a seller that did not answer or refused, a
 * receipt that failed its check, a failure the node does not explain) leaves
 * open whether the call was served and charged.
 */
export const REFUSED_BEFORE_CALL = new Set([
  ...KEY_GONE, 'key_rate', 'bad_request', 'service_not_allowed', 'epoch_ending', 'no_subscription', 'no_seller',
  'soft_ceiling', 'session_key_missing', 'request_too_large', 'key_budget', 'MarketplaceOff',
]);

/** The gateway's answers that it is too busy to take the call now, before it calls anyone: try again in a moment. */
export const TRY_AGAIN = new Set(['budget_busy', 'gateway_busy']);

/**
 * A failed send: in plain words, its code, and how it ended: refused before
 * any call (`uncharged`), too busy to take it now (`busy`, with when to try
 * again), or of an outcome that may have been charged (`unknown`).
 */
export interface SendError { copyKey: CopyKey; code: string; outcome: 'uncharged' | 'busy' | 'unknown'; retryAfter: number | null }

/** The page's key as it stands: its id, and whether its budget ran out. */
export const currentPageKey = (): PageKey | null => pageKey;

/**
 * One gateway call with the page's key, made first if needed from `value`,
 * the subscription's value as the node shows it now. A key the gateway no
 * longer takes was refused before any seller was called, so the call is made
 * once more with a new key. `track.called` says, after a failure, whether a
 * call went out whose outcome is open.
 */
export async function callWithPageKey<T>(value: () => Promise<string>, call: (secret: string) => Promise<T>, onKey: (keyId: string) => void, track: { called: boolean }): Promise<T> {
  const v = await value();
  let key = await playgroundKey(v);
  onKey(key.keyId);
  try {
    track.called = true;
    return await call(key.secret);
  } catch (err) {
    if (!isMarketplaceError(err) || !KEY_GONE.has(err.code)) throw err;
    track.called = false;
    dropPlaygroundKey(key.keyId);
    key = await playgroundKey(v);
    onKey(key.keyId);
    track.called = true;
    return await call(key.secret);
  }
}

/** A failed call in plain words: refused before any seller was called, too busy now, or of an outcome left open. */
export function sendErrorOf(err: unknown, called: boolean): SendError {
  const d = describeError(err);
  const uncharged = !called || (isMarketplaceError(err) && (err.unsent || REFUSED_BEFORE_CALL.has(err.code)));
  const outcome = isMarketplaceError(err) && TRY_AGAIN.has(err.code) ? 'busy' : uncharged ? 'uncharged' : 'unknown';
  return { copyKey: d.copyKey, code: d.code ?? 'Error', outcome, retryAfter: d.retryAfter };
}
