// SPDX-License-Identifier: Apache-2.0

/**
 * The seller's call services (OT-RFC-27, calls.ts): what it sells per call,
 * beside its models (seller.ts, whose checks a call passes first).
 *
 * - **Pinned.** A call service's definition is read from its backend when the
 *   seller loads and at each tick, and every call runs the definition as read
 *   then: a change to what its IRI names never changes what is sold. One that
 *   cannot be sold now (gone, or no longer computing to its IRI) is neither
 *   offered nor served; a read that fails, or takes longer than a call may,
 *   keeps the last, and one past that time is stopped. A service's read never
 *   starts beside one still going, and the seller's stop stops them all. The
 *   services are read at once, beside landing, which never waits for them
 *   (seller.ts).
 * - **Its service id.** A saved query's is fixed by its IRI. An operation's is
 *   its approval's (calls.ts), read with its definition: when what the approval
 *   runs changes, the service is sold under its new id, and the old one is
 *   withdrawn. Its calls served under the old id are still answered when
 *   repeated: from memory while their answers are kept, then by the operation
 *   as it is sold now, found by the ledger's record of the call, from its
 *   execution record, as long as that commits to what the receipt does.
 * - **Its turn.** A call runs only while the whole of its service's time
 *   still fits the time its buyer waits, counted from when the call came, so
 *   its checks and the calls before it count too: at once while the service
 *   runs fewer than `capacity` calls, else when one ends, if that is soon
 *   enough and before its request expires. Otherwise it is refused, and
 *   nothing runs.
 * - **A call** runs with its inputs, within the service's time; its output is
 *   checked against the service's limits, and one over them is refused and
 *   nothing signed. The receipt is one unit at the request's price, committing
 *   to the definition, the inputs and the output (`callCommitmentOf`). The
 *   ledger keeps the call, the digest of its inputs and its output's size, not
 *   the output; the answer is kept in memory a while (`ANSWER_KEPT_MS`), so a
 *   repeat is answered from it and nothing runs again.
 * - **A repeat once that is gone**, as after a restart: only with the inputs
 *   of the call served, and only before its request expires, its wait for a
 *   turn and its run included. Its backend answers it again
 *   (`CallRun.repeat`): a saved query runs once more, and an operation's
 *   answer is read from its execution record, so it never runs twice. The
 *   answer goes back when it commits to what the receipt does, kept no longer
 *   than the request lives. When it does not (its data changed, or it reads
 *   the clock), or the backend has lost it, the repeat is refused, and so is
 *   every later one. The receipt stands: the seller cannot tell an answer
 *   lost on the way from one its buyer holds, and a served call is never left
 *   unpaid.
 */
import {
  QUERY_INFERENCE_RECEIPT_TYPES,
  type MarketplaceChainAdapter,
  type MarketplaceDomain,
  type QueryInferenceReceipt,
  type ServiceRequest,
} from '@origintrail-official/dkg-chain';
import {
  CallOutputError,
  callCommitmentFor,
  callCommitmentOf,
  callInputsOf,
  callOutputOf,
  callServiceIdOf,
  callTargetOf,
  inputsDigestOf,
  operationInputsOf,
  operationOutputOf,
  type CallDefinition,
  type CallInputs,
} from './calls.js';
import type { SellerLedger, ServedCall } from './ledger.js';
import type { OfferedCall } from './offers-call.js';
import {
  PEER_LIMITS,
  WireError,
  receiptToWire,
  refusal,
  requestToWire,
  type ReceiptWire,
  type ServeRefusal,
} from './wire.js';

/** A call's answer is kept this long at most, for a repeat; never past its request's expiry. */
export const ANSWER_KEPT_MS = 10 * 60_000;
/** The answers kept for repeats, at most this many bytes of output; the oldest go first. */
export const ANSWERS_KEPT_BYTES = 64 * 1024 * 1024;
/** The longest a call may take from when it comes to when its answer goes: ten seconds inside the buyer's wait. */
const CALL_TIME_MS = PEER_LIMITS.serveTimeoutMs - 10_000;
/**
 * The longest time a call service may give a call's run: ten seconds inside `CALL_TIME_MS`, for the call's checks
 * before its run. A call whose checks leave less than its service's time is refused, not run.
 */
export const MAX_CALL_TIMEOUT_MS = CALL_TIME_MS - 10_000;
/** The default number of calls a call service runs at once. */
export const DEFAULT_CALL_CAPACITY = 2;
/** Served calls run again to another answer, kept so their later repeats run nothing: the newest this many. */
const GONE_KEPT = 10_000;

/** What runs a call service's calls: the daemon's, over the node's own store, or through its Graph Computer. */
export interface CallBackend {
  /**
   * The definition as it can be sold now; `null` when it cannot. Read when the seller loads and at each tick;
   * `signal` stops a read the seller has given up on, past its time or as the seller stops.
   */
  describe(signal?: AbortSignal): Promise<CallDefinition | null>;
  /**
   * Run `definition` with `inputs`, which the seller checked against it, within `limits`, for the call `call`. The
   * output is what the backend read; the seller checks it against the limits. A repeat (`call.repeat`) is of a call
   * served before whose answer the seller no longer keeps: a backend that keeps its runs' answers gives it from there
   * and runs nothing, and throws `CallAnswerGone` when it has none; one that keeps none runs the call again. Throws
   * `CallRefused` for a call refused as asked; anything else is a failure.
   */
  run(definition: CallDefinition, inputs: CallInputs, limits: CallRunLimits, call: CallRun): Promise<unknown>;
  /**
   * A served call's answer from what the backend keeps of it, running nothing and reading no definition: an
   * operation's, from its execution record; `CallAnswerGone` when it has none. A repeat of a call whose service sells
   * nothing now, as when an operation's approval is withdrawn, is answered so. A backend that keeps nothing has none.
   */
  recall?(call: CallRun): Promise<unknown>;
}

/** The call a run is for. */
export interface CallRun {
  /** The digest of its request: a backend that keeps its runs keys them by it, so a repeat of the call finds its run. */
  requestDigest: string;
  /** Whether it was served before, and runs again for a repeat whose answer the seller no longer keeps. */
  repeat: boolean;
}

export interface CallRunLimits {
  timeoutMs: number;
  maxRows: number;
  maxResultBytes: number;
  signal: AbortSignal;
}

/** A call its backend refused as asked: its inputs (`BadRequest`), or an output over the limits (`ResultTooLarge`). */
export class CallRefused extends Error {
  constructor(readonly code: 'BadRequest' | 'ResultTooLarge', message: string) {
    super(message);
    this.name = 'CallRefused';
  }
}

/** A repeat its backend cannot answer: what it kept of the call is gone. The repeat is refused, and the receipt stands. */
export class CallAnswerGone extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CallAnswerGone';
  }
}

/** A call service in a seller's settings. */
export interface SellerCallSetting {
  /** Its service id, when its settings fix it: a saved query's, by its IRI. An operation's is read with its definition. */
  serviceId?: string;
  /** Wei per call, for epochs whose price is not frozen yet. */
  pricePerUnit: bigint;
  /** Calls it runs at once. */
  capacity: number;
  /** Its backend's time limit, in ms. */
  timeoutMs: number;
  maxRows: number;
  maxResultBytes: number;
  backend: CallBackend;
  /**
   * An operation's: the operation it sells, by its graph and IRI, as its settings name it. A repeat of a call served
   * under an id it has no longer, or while it sells nothing, finds it by this, after a restart too.
   */
  operation?: { contextGraphId: string; operationIri: string };
}

/** A call service a seller sells: a setting under the service id it sells now, or sold before. */
export interface SellerCallService extends SellerCallSetting {
  serviceId: string;
}

/** A served call to a call service, as it is answered. */
export interface CallServeAnswer {
  ok: true;
  result: { kind: 'call'; output: unknown };
  receipt: ReceiptWire;
  receiptSignature: string;
  budgetIndex: number;
}

/** What a call that passed the seller's checks brings to its run. */
export interface CallAt {
  requestDigest: string;
  signature: string;
  buyer: string;
  budgetIndex: number;
  epoch: number;
  from: string;
  /** When the seller took the message, by this host's clock. */
  startedAt: number;
  /** Whether the request can still be served and its receipt signed before it expires. */
  inTime(): boolean;
}

export interface CallServicesDeps {
  chain: MarketplaceChainAdapter;
  ledger: SellerLedger;
  signer: string;
  services: readonly SellerCallSetting[];
  /** Keep a call whose backend ran but gave nothing to sign, so a repeat does not run it again (seller.ts). */
  failedOnce(requestDigest: string, refused: ServeRefusal): ServeRefusal;
  /** The answers kept for repeats, at most this many bytes of output; `ANSWERS_KEPT_BYTES` unless set. */
  answersKeptBytes?: number;
  log?: (message: string) => void;
}

const messageOf = (err: unknown) => (err instanceof Error ? err.message : String(err));
/** A repeat past its request's expiry: its answer is given no more. */
const expired = () => refusal('Expired', 'the call was served; its answer is no longer kept');
/**
 * Free a call's place once its backend's own run ends, at once when none started: a run past its time, asked to stop,
 * may go on a while, and the place stays taken till it does, so a service never runs more than its capacity.
 */
function freeWhenRun(held: { run?: Promise<unknown> }, release: () => void): void {
  if (held.run) void held.run.then(release, release);
  else release();
}

/** A call that has no turn to run in its time (`CallServices.turn`). */
const noTurn = (why: 'late' | 'busy') =>
  refusal('Unavailable', why === 'late' ? 'too little of the time its buyer waits is left for its run' : 'the service has as many calls as it runs at once');

/**
 * A call service of the settings, its service as last read, and its definition then: `null` while it cannot be sold.
 * By this host's clock, in ms: when its definition was last read, or the seller started before any was, and when a
 * call of it last ran to an answer since; `null` before one has.
 */
interface Entry {
  setting: SellerCallSetting;
  service?: SellerCallService;
  definition: CallDefinition | null;
  read: boolean;
  checkedAt: number;
  answeredAt: number | null;
}

export class CallServices {
  /** Every service id its call services were sold under since it started, by service id: a call to one is a call service's. */
  readonly services = new Map<string, SellerCallService>();
  private readonly entries: Entry[];
  /** service id => its calls running, and those waiting their turn, oldest first. */
  private readonly turns = new Map<string, { running: number; waiting: Array<() => boolean> }>();
  /** request digest => a served call's answer, while it may be repeated, and its output's size. */
  private readonly answers = new Map<string, { answer: CallServeAnswer; until: number; bytes: number }>();
  private answerBytes = 0;
  /** request digest => a repeat's run of its call again, which other repeats meanwhile wait for. */
  private readonly reruns = new Map<string, Promise<CallServeAnswer | ServeRefusal>>();
  /** request digest => the refusal of a served call run again to another answer: its later repeats get it at once. */
  private readonly gone = new Map<string, ServeRefusal>();
  /** The read of every service's definition now going (`refreshing`), which one asked for meanwhile waits for. */
  private reading: Promise<void> | undefined;
  /** The service ids operations' calls in the ledger were served under, read once (`takesInputs`). */
  private servedUnder: Set<string> | undefined;
  /**
   * call service => its definition read still going, and what stops it: one is never started beside it. By its
   * entry, not its service id, which an operation's read may change, or not know yet.
   */
  private readonly describing = new Map<Entry, { read: Promise<CallDefinition | null>; stop: AbortController }>();

  constructor(private readonly deps: CallServicesDeps) {
    this.entries = deps.services.map((setting) => {
      const service = setting.serviceId === undefined ? undefined : { ...setting, serviceId: setting.serviceId.toLowerCase() };
      if (service) this.services.set(service.serviceId, service);
      return { setting, ...(service ? { service } : {}), definition: null, read: false, checkedAt: Date.now(), answeredAt: null };
    });
  }

  /**
   * Read each service's definition again, all at once, each within the time a call of it may run: one whose read
   * fails or takes longer keeps the last; one for another service id than its settings fix, none. An operation is
   * sold under the id its definition names.
   */
  async refresh(): Promise<void> {
    await Promise.all(this.entries.map((entry) => this.refreshOne(entry)));
  }

  /** Stop every definition read still going: the seller is stopping. */
  stop(): void {
    for (const { stop } of this.describing.values()) stop.abort();
  }

  /**
   * `refresh`, then `after`; or the read still going, whose own `after` then runs once it ends. Never two at once, so
   * an older read never pins over a newer one.
   */
  refreshing(after: () => void): Promise<void> {
    return (this.reading ??= this.refresh().then(after).finally(() => {
      this.reading = undefined;
    }));
  }

  private async refreshOne(entry: Entry): Promise<void> {
    const was = entry.service?.serviceId;
    let going = this.describing.get(entry);
    if (!going) {
      const stop = new AbortController();
      // A backend that throws at once fails its read as one that rejects does.
      const read = (async () => entry.setting.backend.describe(stop.signal))();
      going = { read, stop };
      this.describing.set(entry, going);
      // Kept until it settles, whoever stopped waiting for it, so a read given up on is never run twice at once.
      void read.catch(() => undefined).finally(() => this.describing.delete(entry));
    }
    const { read, stop } = going;
    let definition: CallDefinition | null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      definition = await Promise.race([
        read,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            stop.abort();
            reject(new Error(`not read in ${entry.setting.timeoutMs} ms`));
          }, entry.setting.timeoutMs);
        }),
      ]);
      // A read stopped past its time or as the seller stops may answer as if nothing could be sold: it tells nothing.
      if (stop.signal.aborted) return;
    } catch (err) {
      this.deps.log?.(`[marketplace] the definition of ${was ?? 'a call service'} was not read; the last stays: ${messageOf(err)}`);
      return;
    } finally {
      clearTimeout(timer);
    }
    const id = definition && callServiceIdOf(definition);
    const fixed = entry.setting.serviceId?.toLowerCase();
    if (id && fixed !== undefined && id !== fixed) {
      this.deps.log?.(`[marketplace] the definition read for ${fixed} is another service's: it is not sold`);
      definition = null;
    } else if (id && id !== was) {
      entry.service = this.services.get(id) ?? { ...entry.setting, serviceId: id };
      this.services.set(id, entry.service);
      if (was) this.deps.log?.(`[marketplace] what ${was} sold changed: it is sold as ${id}, and the offer of ${was} is withdrawn`);
    }
    if (entry.read && (entry.definition === null) !== (definition === null)) {
      this.deps.log?.(`[marketplace] ${entry.service?.serviceId} ${definition ? 'can be sold again' : 'can no longer be sold, and its offer is withdrawn'}`);
    }
    entry.definition = definition;
    entry.read = true;
    entry.checkedAt = Date.now();
  }

  /** The definition a service sells now; `null` while it sells none, `undefined` for no call service of this seller. */
  definitionOf(serviceId: string): CallDefinition | null | undefined {
    const id = serviceId.toLowerCase();
    if (!this.services.has(id)) return undefined;
    return this.entries.find((e) => e.service?.serviceId === id)?.definition ?? null;
  }

  /**
   * Whether a call to `serviceId` is a call service's, its body read as one: an id its call services are sold under
   * now or were since it started, or one an operation's call was served under before, as the ledger keeps it, which a
   * repeat of that call names once the operation is sold under another id, after a restart too.
   */
  takesInputs(serviceId: string): boolean {
    const id = serviceId.toLowerCase();
    // Read from the ledger once it is loaded, when the first call comes: the ids since are in `services`.
    this.servedUnder ??= new Set((['served', 'sent', 'landed', 'missed'] as const).flatMap((state) => this.deps.ledger.inState(state))
      .filter((c) => c.call?.operation).map((c) => c.request.serviceId.toLowerCase()));
    return this.services.has(id) || this.servedUnder.has(id);
  }

  /**
   * The call service a served call is answered again by, and its definition now: the one sold under the id it was
   * served under; or, an operation's whose service id changed with what it runs, or after a restart, the one set to
   * sell its operation, as the ledger names it, with no definition while it sells nothing (its approval withdrawn):
   * its backend then recalls the answer (`runOnce`). Its record ties the answer to the receipt either way (`runAgain`).
   */
  private servingAgain(served: ServedCall): { service: SellerCallService; definition: CallDefinition | null } | undefined {
    const id = served.request.serviceId.toLowerCase();
    const sold = this.entries.find((e) => e.definition && e.service?.serviceId === id);
    if (sold) return { service: sold.service!, definition: sold.definition };
    const operation = served.call?.operation;
    if (!operation) return undefined;
    const sells = (e: Entry) => {
      const o = e.setting.operation ?? (e.definition?.kind === 'graph-operation' ? e.definition : undefined);
      return o !== undefined && o.contextGraphId === operation.contextGraphId && o.operationIri === operation.operationIri;
    };
    const entry = this.entries.find(sells);
    // Sold under another id now, it runs the repeat as that; sold no more, its backend recalls the answer (`runOnce`).
    return entry && { service: entry.service ?? { ...entry.setting, serviceId: id }, definition: entry.definition };
  }

  /**
   * When a service's definition was last read, or the seller started before any was, and when a call of it last ran
   * to an answer since, by this host's clock in ms; `undefined` for an id none of them is listed under (`listed`).
   */
  timesOf(serviceId: string): { checkedAt: number; answeredAt: number | null } | undefined {
    const entry = this.entries.find((e) => e.service?.serviceId === serviceId.toLowerCase());
    return entry && { checkedAt: entry.checkedAt, answeredAt: entry.answeredAt };
  }

  /** The service ids its call services are sold under: each one's now, or its last while it cannot be sold. */
  listed(): string[] {
    return this.entries.flatMap((e) => (e.service ? [e.service.serviceId] : []));
  }

  /** Configured operations whose backend has yet to report a service ID. */
  unresolvedOperations() {
    return this.entries.flatMap(({ service, setting }) => !service && setting.operation
      ? [{ operation: setting.operation, pricePerUnit: setting.pricePerUnit }] : []);
  }

  /** What the call services offer now: those whose definition can be sold. */
  offered(): OfferedCall[] {
    return this.entries.flatMap(({ service, definition }) =>
      service && definition
        ? [{ serviceId: service.serviceId, definition, maxRows: service.maxRows, maxResultBytes: service.maxResultBytes, timeoutMs: service.timeoutMs, capacity: service.capacity }]
        : []);
  }

  /**
   * Serve a call that passed the seller's checks, its inputs checked against `definition`: its turn, its run, its
   * output checked, its receipt signed and the call kept before the answer goes back.
   */
  async serve(
    service: SellerCallService,
    definition: CallDefinition,
    request: ServiceRequest,
    inputs: CallInputs,
    at: CallAt,
    domain: MarketplaceDomain,
  ): Promise<CallServeAnswer | ServeRefusal> {
    const release = await this.turn(service, at.startedAt);
    if (typeof release === 'string') return noTurn(release);
    const held: { run?: Promise<unknown> } = {};
    try {
      if (!at.inTime()) return refusal('Expired');
      let output: unknown;
      try {
        output = await this.runOnce(service, definition, inputs, { requestDigest: at.requestDigest, repeat: false }, held);
      } catch (err) {
        return this.deps.failedOnce(at.requestDigest, this.refusalOf(service, err));
      }
      const entry = this.entries.find((e) => e.service?.serviceId === service.serviceId);
      if (entry) entry.answeredAt = Date.now();
      try {
        const completedAt = Math.max((await this.deps.chain.getEpochTimes()).now, request.issuedAt);
        // The chain refuses a receipt completed after its request's expiry: no receipt, and no answer.
        if (completedAt > request.expiry) return this.deps.failedOnce(at.requestDigest, refusal('Expired'));
        const receipt: QueryInferenceReceipt = {
          requestDigest: at.requestDigest,
          resultCommitment: callCommitmentOf(definition, inputs, output),
          units: 1n,
          valueWei: request.pricePerUnit,
          completedAt,
        };
        const receiptSignature = await this.deps.chain.signTypedDataAs(this.deps.signer, domain, QUERY_INFERENCE_RECEIPT_TYPES, { ...receipt });
        const bytes = new TextEncoder().encode(JSON.stringify(output)).length;
        const served: ServedCall = {
          requestDigest: at.requestDigest,
          subscriptionId: request.subscriptionId,
          buyer: at.buyer,
          budgetIndex: at.budgetIndex,
          epoch: at.epoch,
          request: requestToWire(request),
          signature: at.signature,
          receipt: receiptToWire(receipt),
          receiptSignature,
          call: {
            kind: definition.kind, inputsDigest: inputsDigestOf(inputs), outputBytes: bytes,
            ...(definition.kind === 'graph-operation' ? { operation: { contextGraphId: definition.contextGraphId, operationIri: definition.operationIri } } : {}),
          },
          peerId: at.from,
        };
        await this.deps.ledger.recordServed(served);
        const answer: CallServeAnswer = {
          ok: true, result: { kind: 'call', output }, receipt: served.receipt, receiptSignature, budgetIndex: at.budgetIndex,
        };
        this.keep(at.requestDigest, answer, bytes, Math.max(0, request.expiry - completedAt) * 1_000);
        return answer;
      } catch (err) {
        this.deps.log?.(`[marketplace] a call to ${service.serviceId} could not be served: ${messageOf(err)}`);
        return this.deps.failedOnce(at.requestDigest, refusal('Unavailable'));
      }
    } finally {
      freeWhenRun(held, release);
    }
  }

  /**
   * A repeat of a served call, from the peer it was served to with its own signature (seller.ts checks both): the
   * answer kept, or, once that is gone, the call run once more (the module comment). `body` is the repeat's own,
   * `chainNow` the chain's time as the seller has it (`undefined` before it has read it), and `startedAt` when the
   * seller took it, by this host's clock.
   */
  async repeat(served: ServedCall, body: { inputs: unknown }, chainNow: number | undefined, startedAt: number): Promise<CallServeAnswer | ServeRefusal> {
    const digest = served.requestDigest;
    // Not before the seller has read the chain's time, as a new call is not: until then, a request that expired can't
    // be told from one in its time, as after a restart whose first read of it failed.
    if (chainNow === undefined) return refusal('NotServing');
    // A repeat is answered only before its request expires, from memory or run again: when it does, on this host's clock.
    if (chainNow > served.request.expiry) return expired();
    const until = Date.now() + (served.request.expiry - chainNow) * 1_000;
    const kept = this.answers.get(digest);
    if (kept && kept.until > Date.now()) return kept.answer;
    // Run again to another answer before, or its receipt refused on chain: nothing runs for it again.
    const gone = this.gone.get(digest);
    if (gone) return gone;
    if (this.deps.ledger.stateOf(digest) === 'refused') return refusal('Unavailable', 'the call was served; its answer is no longer kept');
    const again = this.servingAgain(served);
    if (!again) return refusal('Unavailable', 'the call was served; its answer is no longer kept');
    const { service, definition } = again;
    let inputs: CallInputs;
    try {
      inputs = definition ? callInputsOf(definition, body.inputs) : operationInputsOf(body.inputs);
    } catch (err) {
      return refusal('BadRequest', err instanceof WireError ? err.message : undefined);
    }
    if (inputsDigestOf(inputs) !== served.call?.inputsDigest) return refusal('BadRequest', 'the inputs are not those of the call served');
    let rerun = this.reruns.get(digest);
    if (!rerun) {
      rerun = this.runAgain(service, definition, inputs, served, until, startedAt).finally(() => this.reruns.delete(digest));
      this.reruns.set(digest, rerun);
    }
    return rerun;
  }

  /**
   * A served call answered again by its backend, for a repeat taken at `startedAt`, its answer given when it commits
   * to what its receipt does, and kept, only before `until`, when its request expires (this host's clock); otherwise
   * refused, its receipt standing.
   */
  private async runAgain(
    service: SellerCallService,
    definition: CallDefinition | null,
    inputs: CallInputs,
    served: ServedCall,
    until: number,
    startedAt: number,
  ): Promise<CallServeAnswer | ServeRefusal> {
    const digest = served.requestDigest;
    const release = await this.turn(service, startedAt);
    if (typeof release === 'string') return noTurn(release);
    // Its wait for a turn may outlast its request.
    if (Date.now() > until) {
      release();
      return expired();
    }
    let output: unknown;
    const held: { run?: Promise<unknown> } = {};
    try {
      output = await this.runOnce(service, definition, inputs, { requestDigest: digest, repeat: true }, held);
    } catch (err) {
      // A failure that may pass: a later repeat may find the answer.
      if (!(err instanceof CallRefused || err instanceof CallOutputError || err instanceof CallAnswerGone)) return refusal('UpstreamError');
      output = undefined;
    } finally {
      freeWhenRun(held, release);
    }
    // An operation's receipt commits to the service id it was served under, which its definition read since, if any,
    // may no longer have.
    const operationIri = served.call?.operation?.operationIri ?? (definition?.kind === 'graph-operation' ? callTargetOf(definition) : undefined);
    const committed = (value: unknown) => (operationIri !== undefined
      ? callCommitmentFor('graph-operation', operationIri, served.request.serviceId.toLowerCase(), inputs, value)
      : callCommitmentOf(definition!, inputs, value));
    if (output !== undefined && committed(output) === served.receipt.resultCommitment) {
      // So may its run: the answer then goes back no more.
      if (Date.now() > until) return expired();
      const answer: CallServeAnswer = {
        ok: true, result: { kind: 'call', output }, receipt: served.receipt, receiptSignature: served.receiptSignature, budgetIndex: served.budgetIndex,
      };
      this.keep(digest, answer, new TextEncoder().encode(JSON.stringify(output)).length, until - Date.now());
      return answer;
    }
    // Another answer, or none: the seller cannot tell whether its buyer holds the first, so the receipt stands.
    this.deps.log?.(`[marketplace] a call to ${service.serviceId}, run again, did not give the answer its receipt commits to; its repeats are refused`);
    const refused = refusal('Unavailable', 'the call was served; its answer is no longer kept and could not be given again');
    this.gone.delete(digest);
    this.gone.set(digest, refused);
    if (this.gone.size > GONE_KEPT) this.gone.delete(this.gone.keys().next().value!);
    return refused;
  }

  /**
   * One run of the backend, within the service's time, its output checked against the service's limits. The time is
   * the clock's as well as the timer's: a backend that holds this thread past it answers before the timer can fire.
   * `held.run` is the backend's own run, which may go on past the answer, asked to stop or not.
   */
  private async runOnce(
    service: SellerCallService,
    definition: CallDefinition | null,
    inputs: CallInputs,
    call: CallRun,
    held: { run?: Promise<unknown> },
  ): Promise<unknown> {
    // With no definition, an operation's served call whose service sells nothing now: recalled, run nothing.
    const recalled = () => (service.backend.recall ? service.backend.recall(call) : Promise.reject(new CallAnswerGone('its backend keeps no answers')));
    const controller = new AbortController();
    const late = () => new Error(`no answer in ${service.timeoutMs} ms`);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(late());
      }, service.timeoutMs);
    });
    const started = performance.now();
    try {
      const limits = { timeoutMs: service.timeoutMs, maxRows: service.maxRows, maxResultBytes: service.maxResultBytes, signal: controller.signal };
      const run = definition ? service.backend.run(definition, inputs, limits, call) : recalled();
      held.run = run;
      const output = await Promise.race([run, timeout]);
      if (performance.now() - started > service.timeoutMs) throw late();
      return definition ? callOutputOf(definition, output, service) : operationOutputOf(output, service);
    } finally {
      clearTimeout(timer);
    }
  }

  /** A failed run's refusal: as asked (`BadRequest`, `ResultTooLarge`), or the backend's failure, to retry. */
  private refusalOf(service: SellerCallService, err: unknown): ServeRefusal {
    if (err instanceof CallRefused) return refusal(err.code, err.message);
    if (err instanceof CallOutputError && err.code === 'ResultTooLarge') return refusal('ResultTooLarge', err.message);
    this.deps.log?.(`[marketplace] the backend of ${service.serviceId} failed: ${messageOf(err)}`);
    return refusal('UpstreamError');
  }

  /**
   * A place among the service's running calls, for a call taken at `startedAt` whose run, the whole of the service's
   * time, still ends within `CALL_TIME_MS` of then: at once while the service runs fewer than its capacity, else when
   * one ends, if that is soon enough. `'late'` when the run no longer fits, even at once; `'busy'` when no place comes
   * while it does.
   */
  private async turn(service: SellerCallService, startedAt: number): Promise<(() => void) | 'late' | 'busy'> {
    // How long the call may wait for its place and still have the whole of its run within its time.
    const wait = startedAt + CALL_TIME_MS - service.timeoutMs - Date.now();
    if (wait < 0) return 'late';
    const id = service.serviceId.toLowerCase();
    const turns = this.turns.get(id) ?? { running: 0, waiting: [] };
    this.turns.set(id, turns);
    // A place freed goes to the first waiting call still in its time; with none, it is free.
    const release = () => {
      for (let next = turns.waiting.shift(); next; next = turns.waiting.shift()) if (next()) return;
      turns.running--;
    };
    if (turns.running < service.capacity) {
      turns.running++;
      return release;
    }
    const deadline = startedAt + CALL_TIME_MS - service.timeoutMs;
    return new Promise((resolve) => {
      // A place that comes once the wait has run out by the clock, as when the thread was held past the timer, is not taken.
      const granted = (): boolean => {
        clearTimeout(timer);
        if (Date.now() > deadline) {
          resolve('busy');
          return false;
        }
        resolve(release);
        return true;
      };
      const timer = setTimeout(() => {
        turns.waiting.splice(turns.waiting.indexOf(granted), 1);
        resolve('busy');
      }, wait);
      turns.waiting.push(granted);
    });
  }

  /** Keep an answer for repeats for `ms` (at most `ANSWER_KEPT_MS`), within `ANSWERS_KEPT_BYTES`, the oldest going first. */
  private keep(digest: string, answer: CallServeAnswer, bytes: number, ms: number): void {
    const now = Date.now();
    const was = this.answers.get(digest);
    if (was) this.answerBytes -= was.bytes;
    this.answers.delete(digest);
    this.answers.set(digest, { answer, bytes, until: now + Math.min(ms, ANSWER_KEPT_MS) });
    this.answerBytes += bytes;
    for (const [key, kept] of this.answers) {
      if (key === digest || (kept.until > now && this.answerBytes <= (this.deps.answersKeptBytes ?? ANSWERS_KEPT_BYTES))) continue;
      this.answers.delete(key);
      this.answerBytes -= kept.bytes;
    }
  }
}
