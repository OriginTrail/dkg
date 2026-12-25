/**
 * #3591 — can a publisher wallet pay for its next publication? The claim asks this, so a job is
 * never claimed by a wallet the chain has just refused for funds while another wallet could pay.
 *
 * The answer rests on evidence about each wallet, never on a guess. Until the chain refuses a
 * wallet's publication for funds, the wallet claims freely and nothing is read. A definitive
 * refusal (the node turned the transaction away before the mempool, or the adapter found no funded
 * wallet before signing) keeps that wallet, and only that wallet, out of claims for a cooldown that
 * doubles while it stays short (30 s to 10 min). After each cooldown a fresh balance reading
 * decides: the wallet is back once it covers the cost the node stated for the refused transaction
 * (`have X want Y`, `balance X, tx cost Y`), or, when the node stated none, once its native
 * balance, its TRAC balance or the coverage of its Publishing Conviction Account grew since the
 * refusal (a top-up, a registered or funded account, a new epoch's allowance). The balances at the
 * refusal are the ones the refusal carries, when it does: a reading after it can already hold a
 * top-up. A reading right after the refusal fills in the rest, so a top-up that lands before that
 * reading goes unseen for what the refusal did not carry, until the attempt after an hour.
 *
 * A stated cost is the cost of one transaction, so it never applies to other wallets: costs vary
 * with the operation, the payload and the gas price, and another wallet may pay for a cheaper job.
 * A refused wallet with no top-up gets one more attempt after an hour, because a stated cost also
 * goes stale when the gas price falls. Gas and balances can still change between the claim and
 * the send; the refusal that follows is again definitive, so the job is retried rather than lost
 * (`insufficient_funds` is in the automatic retry lane).
 *
 * #3639 — a refusal spends none of the job's retries while nobody gets paid, so a job outlasts a
 * shortage of any length, and these waits are all that paces its attempts. Once another publication
 * has been paid for since the job's last refusal, the job is what is too expensive: that refusal
 * spends a retry like any failure, and the job ends instead of benching wallets for good.
 *
 * Readings happen only for a refused wallet: right after the refusal, and when its cooldown is over
 * and it has a candidate job. They never run under the claim lock: the claim gets `false` while a
 * reading is pending, and the reading's end pokes the wallet's loop. A reading that fails or does
 * not answer in time counts as unreadable, and an unreadable balance never keeps a wallet out.
 *
 * A wallet that is back and refused again within an hour goes on from the wait it came from, also
 * after a reading that showed enough (#3639): an endpoint can keep refusing what a balance covers.
 *
 * The refused transaction need not be the publication: the Context Graph's registration before it is
 * paid by the node's primary wallet, and such a refusal names that wallet. Only the named wallet is
 * kept out then. The wallet that claimed the job goes on claiming, so nothing would hold the job
 * back: its next retry waits as long as the refused wallet does. Several jobs can wait for the same
 * registration, so a refusal during that wait joins it, and only one after it doubles the wait.
 * When only the TRAC for the registration deposit is missing, the job waits in the same way but no
 * wallet is kept out: the named wallet may still pay for other jobs.
 *
 * What other wallets pay for says nothing about the named wallet. So a job refused for that wallet's
 * gas spends a retry only once that wallet itself has paid for a publication since, and a job that
 * waits for the deposit spends none: both keep waiting until the wallet is topped up.
 *
 * State is in memory. After a restart a wallet that is still short is refused once more before
 * it is kept out again; the refused job itself keeps its retry schedule in the store.
 */

import type { PersistedFailedJob } from './async-lift-publisher-utils.js';

/** One wallet's balances in wei; `null` where the read failed. */
export interface AsyncLiftWalletBalances {
  readonly native: bigint | null;
  readonly trac: bigint | null;
  /**
   * TRAC the wallet's Publishing Conviction Account can still cover this epoch: `0n` when the
   * wallet is no agent or the account expired; `null` or absent where it is unknown.
   */
  readonly pca?: bigint | null;
}

/** Reads a publisher wallet's current balances from the chain. */
export type AsyncLiftWalletBalanceReader = (walletId: string) => Promise<AsyncLiftWalletBalances>;

export const WALLET_FUNDING_COOLDOWN_BASE_MS = 30_000;
export const WALLET_FUNDING_COOLDOWN_MAX_MS = 10 * 60_000;
/** How long a refused wallet stays out without a top-up before it gets one more attempt. */
export const WALLET_FUNDING_EVIDENCE_TTL_MS = 60 * 60_000;
/** A balance read that has not answered by then counts as unreadable. */
export const WALLET_FUNDING_READ_TIMEOUT_MS = 15_000;

const UNREADABLE: AsyncLiftWalletBalances = { native: null, trac: null };

interface WalletExclusion {
  readonly since: number;
  cooldownMs: number;
  /** No claim and no new reading before this. */
  until: number;
  /** The cost the node stated for the refused transaction. */
  requiredNativeWei?: bigint;
  /** Carried by the refusal or read right after it: a later reading above it shows a top-up. */
  balancesAtRefusal?: AsyncLiftWalletBalances;
}

interface WalletReading {
  readonly balances: AsyncLiftWalletBalances;
  /** When the read started. */
  readonly at: number;
}

interface WalletFundingRecord {
  excluded?: WalletExclusion;
  /** The wait the wallet last came back from: a refusal within the hour goes on from it. */
  cameBack?: { readonly cooldownMs: number; readonly at: number };
  reading?: WalletReading;
  pendingRead?: Promise<void>;
  /** When the last publication of this wallet known to have reached the chain was sent. */
  paidAt?: number;
}

/** What a job was refused for: the wallet the refusal named, if any, and whether only its TRAC for a deposit was missing. */
interface JobRefusal {
  readonly named?: string;
  readonly forDeposit: boolean;
}

export class AsyncLiftWalletFunding {
  /** By lower-case id: a refusal can name a wallet in another spelling than the queue does. */
  private readonly wallets = new Map<string, WalletFundingRecord>();
  /** When the last publication known to have reached the chain was sent, by any wallet. */
  private lastPaidAt = 0;
  /** The last refusal of each job that waits for its next try. */
  private readonly refusedJobs = new Map<string, JobRefusal>();

  constructor(private readonly options: {
    readonly readBalances?: AsyncLiftWalletBalanceReader;
    readonly now: () => number;
    /** Scheduling only: a reading settled, so the wallet's next claim attempt can decide. */
    readonly onReading: (walletId: string) => void;
  }) {}

  /** May this wallet claim the candidate job now? Synchronous; it may start a reading. */
  mayClaim(walletId: string): boolean {
    const now = this.options.now();
    const wallet = this.wallets.get(walletId.toLowerCase());
    const excluded = wallet?.excluded;
    if (!wallet || !excluded) return true;
    if (now < excluded.until) return false;
    const evidenceHolds = now - excluded.since < WALLET_FUNDING_EVIDENCE_TTL_MS;
    if (evidenceHolds && this.options.readBalances) {
      const reading = wallet.reading;
      if (!reading || reading.at < excluded.until) return this.read(walletId);
      if (!replenished(excluded, reading.balances)) {
        excluded.cooldownMs = nextCooldownMs(excluded);
        excluded.until = now + excluded.cooldownMs;
        return false;
      }
    }
    wallet.excluded = undefined;
    wallet.cameBack = evidenceHolds ? { cooldownMs: excluded.cooldownMs, at: now } : undefined;
    return true;
  }

  /**
   * The chain refused, for funds and definitively, a transaction of the job this wallet claimed. The
   * wallet the refusal names is kept out, by default the claiming one. Returns the time before which
   * the job must not run again: `0` when the claiming wallet's own wait paces it.
   */
  recordRefusal(claimedBy: string, error: unknown, jobId?: string): number {
    const { wallet: named, forDeposit } = walletNamedByRefusal(error);
    if (jobId !== undefined) this.refusedJobs.set(jobId, { named, forDeposit });
    if (named !== undefined && forDeposit) {
      const deposit = `deposit of ${named}`;
      return this.joinRunningWait(deposit, error) ?? this.startWait(deposit, error).until;
    }
    const claimantRefused = named === undefined || named.toLowerCase() === claimedBy.toLowerCase();
    if (claimantRefused) {
      this.keepOut(claimedBy, error);
      return 0;
    }
    return this.joinRunningWait(named, error) ?? this.keepOut(named, error);
  }

  /**
   * Another job was refused for a wallet that is waiting already: the same shortage, seen again. The
   * wait stays as it is, and so do the balances of the first refusal; the highest stated cost counts.
   * Returns when the wait ends, or `undefined` when none is running.
   */
  private joinRunningWait(walletId: string, error: unknown): number | undefined {
    const running = this.wallets.get(walletId.toLowerCase())?.excluded;
    if (!running || this.options.now() >= running.until) return undefined;
    const cost = refusedTransactionCostWei(error);
    if (cost !== undefined && cost > (running.requiredNativeWei ?? 0n)) running.requiredNativeWei = cost;
    return running.until;
  }

  /** Keep this wallet out of claims for its next wait, and read what it holds. Returns when that wait ends. */
  private keepOut(walletId: string, error: unknown): number {
    const exclusion = this.startWait(walletId, error);
    const carried = exclusion.balancesAtRefusal;
    this.read(walletId, (balances) => {
      exclusion.balancesAtRefusal = {
        native: carried?.native ?? balances.native,
        trac: carried?.trac ?? balances.trac,
        pca: balances.pca ?? null,
      };
    });
    return exclusion.until;
  }

  private startWait(walletId: string, error: unknown): WalletExclusion {
    const now = this.options.now();
    const wallet = this.walletRecord(walletId);
    // A wallet outside the queue never claims, so nothing else ends its exclusion.
    const prior = wallet.excluded && now - wallet.excluded.until < WALLET_FUNDING_EVIDENCE_TTL_MS ? wallet.excluded : undefined;
    const cameBack = wallet.cameBack;
    const cooldownMs = nextCooldownMs(prior
      ?? (cameBack && now - cameBack.at < WALLET_FUNDING_EVIDENCE_TTL_MS ? cameBack : undefined));
    const requiredNativeWei = refusedTransactionCostWei(error) ?? prior?.requiredNativeWei;
    const carried = balancesCarriedByRefusal(error, walletId);
    const exclusion: WalletExclusion = {
      since: prior?.since ?? now,
      cooldownMs,
      until: now + cooldownMs,
      ...(requiredNativeWei !== undefined ? { requiredNativeWei } : {}),
      ...(carried ? { balancesAtRefusal: carried } : {}),
    };
    wallet.excluded = exclusion;
    wallet.cameBack = undefined;
    wallet.reading = undefined;
    return exclusion;
  }

  /** A publication reached the chain, so the wallet that signed it could pay for it when it was sent. */
  recordPayment(sentAt: number | undefined, paidBy?: string): void {
    this.lastPaidAt = Math.max(this.lastPaidAt, sentAt ?? 0);
    if (paidBy === undefined) return;
    const wallet = this.walletRecord(paidBy);
    wallet.paidAt = Math.max(wallet.paidAt ?? 0, sentAt ?? 0);
  }

  /**
   * #3639 — does running this failed job again spend one of its retries? Only a refusal for funds can
   * be free, and only until another publication is paid for after the retry that followed the job's
   * previous refusal. For a refusal that names a wallet, that wallet has to be the one that paid, and
   * a missing deposit is free throughout. A restart forgets the refusal and the payments, which leaves
   * the next retry free.
   */
  spendsRetry({ jobId, failure, retries, timestamps }: PersistedFailedJob): boolean {
    const refusal = this.refusedJobs.get(jobId);
    this.refusedJobs.delete(jobId);
    if (failure.code !== 'insufficient_funds') return true;
    if (!refusal || refusal.forDeposit) return false;
    const paidAt = refusal.named === undefined ? this.lastPaidAt : this.walletRecord(refusal.named).paidAt ?? 0;
    return retries.lastRetryReason === 'insufficient_funds' && paidAt >= (timestamps.lastRetriedAt ?? Infinity);
  }

  /** Start one reading for this wallet unless one is pending; the claim waits for it (`false`). */
  private read(walletId: string, then?: (balances: AsyncLiftWalletBalances) => void): false {
    const reader = this.options.readBalances;
    const wallet = this.walletRecord(walletId);
    if (!reader || wallet.pendingRead) return false;
    const at = this.options.now();
    wallet.pendingRead = boundedRead(reader, walletId)
      .then((balances) => {
        wallet.reading = { balances, at };
        then?.(balances);
      })
      .finally(() => {
        wallet.pendingRead = undefined;
        try { this.options.onReading(walletId); } catch { /* Scheduling cannot change the reading. */ }
      });
    return false;
  }

  private walletRecord(walletId: string): WalletFundingRecord {
    const key = walletId.toLowerCase();
    let wallet = this.wallets.get(key);
    if (!wallet) {
      wallet = {};
      this.wallets.set(key, wallet);
    }
    return wallet;
  }
}

/** The first wait, or twice the one before it, up to the longest. */
function nextCooldownMs(previous: { readonly cooldownMs: number } | undefined): number {
  return previous ? Math.min(WALLET_FUNDING_COOLDOWN_MAX_MS, previous.cooldownMs * 2) : WALLET_FUNDING_COOLDOWN_BASE_MS;
}

/** An unreadable balance does not keep a wallet out: the chain still refuses what it cannot pay. */
function covers(nativeWei: bigint | null, requiredWei: bigint): boolean {
  return nativeWei === null || nativeWei >= requiredWei;
}

/**
 * With no stated cost, a top-up is any metric that is larger now than at the refusal: native gas,
 * TRAC, or Publishing Conviction coverage, which grows when an account is registered for the
 * wallet, funded, or starts a new epoch while both balances stay the same. With nothing read at the
 * refusal, the cooldown alone paces the next attempt.
 */
function replenished(excluded: WalletExclusion, balances: AsyncLiftWalletBalances): boolean {
  if (excluded.requiredNativeWei !== undefined) return covers(balances.native, excluded.requiredNativeWei);
  const before = excluded.balancesAtRefusal;
  if (!before) return true;
  const metrics = [
    [before.native, balances.native],
    [before.trac, balances.trac],
    [before.pca ?? null, balances.pca ?? null],
  ] as const;
  return metrics.every(([then]) => then === null) || metrics.some(([then, now]) => mayHaveGrown(then, now));
}

/**
 * A metric read at only one of the two moments cannot be compared, and may be the top-up: the
 * cooldown-paced attempt goes ahead, because an unreadable balance never keeps a wallet out.
 */
function mayHaveGrown(then: bigint | null, now: bigint | null): boolean {
  return then === null || now === null ? then !== now : now > then;
}

async function boundedRead(reader: AsyncLiftWalletBalanceReader, walletId: string): Promise<AsyncLiftWalletBalances> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      // Only bigints count: a reader's malformed answer must not throw inside the claim lock.
      Promise.resolve().then(() => reader(walletId)).then(
        (balances) => ({ native: weiOrNull(balances?.native), trac: weiOrNull(balances?.trac), pca: weiOrNull(balances?.pca) }),
        () => UNREADABLE,
      ),
      new Promise<AsyncLiftWalletBalances>((resolve) => {
        timer = setTimeout(() => resolve(UNREADABLE), WALLET_FUNDING_READ_TIMEOUT_MS);
        timer.unref?.();
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function weiOrNull(value: unknown): bigint | null {
  return typeof value === 'bigint' && value >= 0n ? value : null;
}

/**
 * The cost the node stated for a transaction it refused for funds, from its own text: go-ethereum
 * and Erigon say `have X want Y`, newer go-ethereum `balance X, tx cost Y`. The error is read with
 * its cause chain, since adapters wrap the provider's error. `undefined` when no cost is stated.
 */
export function refusedTransactionCostWei(error: unknown): bigint | undefined {
  for (const current of errorChain(error)) {
    const text = errorText(current);
    const match = /\bhave (\d+) want (\d+)/i.exec(text) ?? /\bbalance (\d+), tx cost (\d+)/i.exec(text);
    if (match) {
      const cost = BigInt(match[2]!);
      if (cost > 0n) return cost;
    }
  }
  return undefined;
}

/**
 * This wallet's entry in the balances a refusal carries: the adapter's no-funded-wallet failure
 * lists what it saw for each wallet when it decided. `undefined` when the refusal carries none.
 */
function balancesCarriedByRefusal(error: unknown, walletId: string): AsyncLiftWalletBalances | undefined {
  const wanted = walletId.toLowerCase();
  for (const current of errorChain(error)) {
    try {
      const entries = (current as { balances?: unknown }).balances;
      if (!Array.isArray(entries)) continue;
      const own = entries.find((entry) => typeof entry?.address === 'string' && entry.address.toLowerCase() === wanted);
      if (own) return { native: weiOrNull(own.nativeWei), trac: weiOrNull(own.tracWei) };
    } catch {
      // A refusal is recorded on the failure path: an unreadable one carries nothing.
    }
  }
  return undefined;
}

/**
 * The wallet a refusal names as the one that could not pay, and whether only its TRAC for the deposit
 * was missing; the chain adapter says both for a registration.
 */
function walletNamedByRefusal(error: unknown): { wallet?: string; forDeposit: boolean } {
  for (const current of errorChain(error)) {
    try {
      const { refusedWalletAddress, refusedForDeposit } = current as { refusedWalletAddress?: unknown; refusedForDeposit?: unknown };
      if (typeof refusedWalletAddress === 'string' && refusedWalletAddress !== '') {
        return { wallet: refusedWalletAddress, forDeposit: refusedForDeposit === true };
      }
    } catch {
      // An unreadable refusal names no wallet.
    }
  }
  return { forDeposit: false };
}

function* errorChain(error: unknown): Generator<unknown> {
  let current = error;
  for (let depth = 0; depth < 5 && current !== undefined && current !== null; depth += 1) {
    yield current;
    current = errorCause(current);
  }
}

function errorText(error: unknown): string {
  try {
    return typeof error === 'string' ? error : String((error as { message?: unknown }).message ?? '');
  } catch {
    return '';
  }
}

function errorCause(error: unknown): unknown {
  try {
    return typeof error === 'object' ? (error as { cause?: unknown }).cause : undefined;
  } catch {
    return undefined;
  }
}
