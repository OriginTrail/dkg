// The busy-slot case of the one-graph promotion suite
// (scripts/devnet-test-one-graph-promotion.mjs): edgeB subscribes to a large
// graph whose Verified Memory the curator has published, and while that
// transfer holds edgeB's only general sync slot, a report arrives in the
// graph's sub-graph and reports that the curator promotes arrive too. The
// judgements are in ../qa/one-graph-promotion.mjs.
//
// The evidence is edgeB's own. Its log names each admission to its sync slots
// with the general pool's policy (`Sync backpressure running <label> (global
// inflight=1/1, queued=0/0)`); the transfer of the large graph is many short
// admissions `durable:<graph>:<peer>`, one or a few assets each. Its
// diagnostics (/api/diagnostics/backpressure, read every second) name the
// running operations and their age, never a graph: a reading dates the
// running durable work's start, and the log ties that start to an admission
// of the transfer and to no other. Durable work never takes the reserved
// shared-memory slot beside the general one, so under one general slot the
// durable work a reading shows holds that slot. A report reaches edgeB through
// gossip and counts only when an admission of the transfer held the slot at
// that moment. A read's completion is not that moment, so edgeB's watch of
// each report starts before the report is created and reads every quarter
// second; the same reads decide the delivery within its bound (from the end
// of the share) and date the arrival between the last read that missed the
// report and the first that found it (arrivalWindow). The first reading
// after that window must show an admission that started before the window
// opened. Because the transfer leaves the slot for moments between admissions,
// edgeA shares again, up to SHARE_ATTEMPTS times, until a receipt lands inside
// one; a receipt in such a gap stops the attempts only when no further
// admission of the transfer comes. A promotion reaches edgeB through edgeB's
// own sync work, which needs the slot itself, or edgeB finalizes it locally
// from gossip, which does not. Its receipt counts when the transfer held the
// slot at some reading between the promotion and the last read that still
// missed the delivery (the delivery contended with it), or held it throughout
// the delivery's window; the watch of each promotion starts before its publish
// request, so that a fast delivery is dated too. Nobody knows beforehand when
// the transfer begins (14 to 34 s after the subscribe), how long it takes (31 s
// and more) and how long a promotion needs (8 to 45 s). So the curator starts
// with the subscribe and promotes one report every PROMOTE_EVERY_MS. One of
// them must arrive within the transfer's life with that evidence. The others
// are ordinary deliveries then, whether they come before, during or after it.
// The report of edgeA must fall within the transfer's life as well. Without
// that evidence the case is not exercised. The transfer itself must
// go on as well: the case watches it until edgeB has the whole large graph, by
// the count edgeB logs at the end of each of its passes, and fails when it
// stands still for longer than STANDSTILL_MS before that. The readings are kept
// in the run's folder.

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { brief, sleep, waitFor } from '../member-sharing/devnet.mjs';
import { heldAt } from '../member-sharing/observation.mjs';
import {
  admissionPolicyProblem, arrivalWindow, assetCounts, assetsMissing, busyReceiptOutcome, contentionSince, countLogLines, deliveryEvidence, durableSyncAttempts, pairOutcome,
  parseAdmissions, receivedDuring, slotHolder, transferContended, transferHeldThrough, transferHistory, transferLifetime, transferOccupancy, transferOutcome, transferStandstill,
} from '../qa/one-graph-promotion.mjs';
import { settled } from './reports.mjs';

/** Case 6 cannot exercise a busy transfer without a fully populated graph. */
export async function prepareBusyTransfer({ graphs, io, curator, report, edges }, size) {
  let graph, took;
  try {
    graph = await graphs.createGraph(curator, 'large', { publishPolicy: 0 });
    took = await graphs.fillLargeGraph(io, curator, graph, size);
  } catch (error) {
    report.fail(6, `the large graph could not be set up: ${error?.message ?? error}; case 6 did not run`, { notRun: true });
    return null;
  }
  const { problems, relayedPairs } = await edges.topologyProblems();
  if (problems.length) {
    report.fail(6, `before the large transfer: the Edges do not reach each other through relays only: ${problems.join('; ')}`, { notRun: true });
    return null;
  }
  report.note(`case 6, before the large transfer: no direct link between Edges; linked through a relay: ${relayedPairs.join(', ') || 'none'}`);
  return { graph, took };
}

const secs = ms => Math.round(ms / 1000);
// How often the curator promotes a report, from edgeB's subscribe to the large graph on.
const PROMOTE_EVERY_MS = 8_000;
// How long the case waits for the first admission of the transfer.
const START_MS = 90_000;
// How often edgeA shares a report during the transfer, at most, until edgeB
// receives one while an admission of the transfer holds its slot.
const SHARE_ATTEMPTS = 6;
// After a receipt that does not count, how long edgeA waits for another
// admission of the transfer before taking the transfer as ended (default).
// Between two of them edgeB checks and stores up to ten assets that the last
// one brought, for up to 17 s with assets of 8000 triples.
const TRANSFER_GAP_MS = 30_000;
// How long the transfer may stand still while edgeB misses assets of the large
// graph. Between two of its admissions lie up to 17 s; a node that waits for
// its next periodic sweep to go on stands still for up to a minute. Before the
// first one edgeB fetches the graph's shared memory from each of its peers in
// the same slot, up to 34 s in all. That is no standstill: it counts from the
// last time the slot was given to such work.
const STANDSTILL_MS = 30_000;
// How long the case waits for the whole large graph once the reports are judged.
const TRANSFER_MS = 120_000;

/**
 * One reading of a node's sync slots: the running operations of every lane
 * of its `sync-global` scheduler, with the moments the request went out and
 * the answer came.
 */
async function slotReading(devnet, node) {
  const sentAt = Date.now();
  const answer = await devnet.api(node, 'GET', '/api/diagnostics/backpressure', undefined, { timeoutMs: 5000 });
  const at = Date.now();
  const scheduler = Array.isArray(answer.json?.schedulers) ? answer.json.schedulers.find(s => s?.scheduler === 'sync-global') : undefined;
  if (answer.status !== 200 || !scheduler) return { at, unreadable: answer.status === 200 ? 'no sync-global scheduler in the diagnostics' : brief(answer) };
  const operations = (Array.isArray(scheduler.lanes) ? scheduler.lanes : []).flatMap(lane => (Array.isArray(lane?.activeOperations) ? lane.activeOperations : [])
    .map(operation => ({ lane: lane.lane, operation: operation?.operation, oldestAgeMs: operation?.oldestAgeMs })));
  return { sentAt, at, operations };
}

/**
 * When a pair's report reached its node, from its watch's reads: { received
 * (the latest moment it can have arrived: the first read that found it
 * completed), window (arrivalWindow) }, received null when the pair did not
 * hold within its bound.
 */
function receipt(pair) {
  const window = arrivalWindow(pair.dating);
  return { received: heldAt(pair) === null || !window ? null : window.by, window };
}

/** Reads a node's sync slots every second until stopped. */
function readSlots(devnet, node) {
  const readings = [];
  let reading = true;
  const done = (async () => {
    while (reading) {
      readings.push(await slotReading(devnet, node));
      await sleep(1000);
    }
  })();
  return { readings, stop: async () => { reading = false; await done; } };
}

/**
 * The case. `ctx` is { devnet, edges, graphs, io, report, caseId, boundMs, startMs, promoteEveryMs,
 * transferGapMs, standstillMs, transferMs, stamp, ensureDefinition, promote }; `main` is the graph, `large`
 * the large graph with the number of its published `assets`, `promotions` the reports the curator promotes
 * from the subscribe on. `ensureDefinition(node, graph, caseId)` is the suite's
 * remedy for a subscriber that holds no definition of a graph, and
 * `promote(caseId, record)` its promotion check (which applies the known
 * gaps), resolving to when the promotion was confirmed, or null;
 * `startMs` is how long the case waits for the transfer to begin (default START_MS),
 * `promoteEveryMs` the time from one promotion to the next (default PROMOTE_EVERY_MS),
 * `transferGapMs` how long, after a receipt that does not count, edgeA
 * waits for another admission of the transfer before taking it as ended
 * (default TRANSFER_GAP_MS), `standstillMs` how long the transfer may stand
 * still with assets missing (default STANDSTILL_MS), and `transferMs` how long
 * the case waits for the whole large graph after the reports (default
 * TRANSFER_MS). Returns the records of the reports shared in the window and the reports promoted, for
 * the cases after it: { shared, promoted }.
 */
export async function busyEdge(ctx, main, large, promotions) {
  const { devnet, edges, graphs, io, report, caseId } = ctx;
  const { curator, edgeA, edgeB } = edges;
  const offset = devnet.logSize(edgeB);
  const slots = readSlots(devnet, edgeB);
  let promoting;
  // However the case ends, its promotions and the readings of edgeB's slots end with it.
  try {
    const subscribedAt = await graphs.subscribe(edgeB, large);
    // The promotions begin with the subscribe and run beside the reports. Each one's watch starts before its
    // publish request (edgeB may finalize the report locally from gossip before
    // the curator's answer comes, and its reads date that too); its bound starts
    // when the promotion is confirmed on chain.
    promoting = (async () => {
      const watches = [];
      const done = [];
      for (const [index, record] of promotions.entries()) {
        await sleep(Math.max(0, subscribedAt + index * (ctx.promoteEveryMs ?? PROMOTE_EVERY_MS) - Date.now()));
        const options = { pending: true, notBefore: Date.now(), fromWhat: 'promotion' };
        const handle = io.watch([
          ...io.pairs(caseId, record, [edgeB], 'vm', { ...options, everyMs: 250 }),
          ...io.pairs(caseId, record, [edgeB], 'gone', { ...options, everyMs: 250 }),
          ...io.pairs(caseId, record, [curator, edgeA], 'vm', options),
          ...io.pairs(caseId, record, [curator, edgeA], 'gone', options),
        ]);
        let at;
        try {
          at = await ctx.promote(caseId, record);
        } catch (error) {
          handle.cancel();
          throw error;
        }
        if (at === null) {
          handle.cancel();
          continue;
        }
        handle.arm(at);
        done.push(record);
        watches.push(handle);
      }
      return { promoted: done, pairs: await settled(watches) };
    })();
    // Awaited further down; a failure until then is reported there.
    promoting.catch(() => {});
    const isTransfer = admission => admission.label.startsWith(`durable:${large.id}:`);
    const admissions = () => parseAdmissions(devnet.logSince(edgeB, offset));
    const started = () => waitFor(async () => {
      const holder = slotHolder(slots.readings.at(-1), admissions(), isTransfer);
      return { ok: holder.state === 'transfer', ...holder };
    }, ctx.startMs ?? START_MS, 500);
    let seen = await started();
    if (!seen.ok) {
      const listed = await io.listingEntry(edgeB, large);
      if (listed.readable && !listed.defined) {
        report.note(`case ${caseId}: no transfer of the large graph in ${edgeB.label}'s general slot within ${secs(ctx.startMs ?? START_MS)} s of its subscribe, and it holds no definition of that graph`);
        await ctx.ensureDefinition(edgeB, large, caseId);
        seen = await started();
      }
    }
    if (!seen.ok) {
      await slots.stop();
      report.fail(caseId, `not exercised: ${edgeB.label}'s transfer of the large graph was never seen in its general sync slot (last reading: ${seen.state}); raise ONE_GRAPH_LARGE_ASSETS / ONE_GRAPH_LARGE_TRIPLES`, { notRun: true });
      return { shared: [], promoted: (await promoting).promoted };
    }
    const policy = admissionPolicyProblem(seen.admission);
    if (policy) report.fail(caseId, `${edgeB.label} does not run the profile's sync policy: ${policy} (its admission ${seen.admission.label})`);
    report.note(`case ${caseId}: ${edgeB.label} runs ${seen.admission.label} in its general sync slot, ${secs(seen.admission.at - subscribedAt)} s after it subscribed to the large graph`);

    const from = Date.now();
    // A report reaches edgeB at once through gossip, often between two of the
    // transfer's admissions. edgeA shares again, up to SHARE_ATTEMPTS times while
    // the transfer runs, until edgeB receives a report while an admission of the
    // transfer holds its slot throughout the window of its arrival.
    const shared = [];
    const reportPairs = [];
    const readingAfter = moment => waitFor(() => ({ ok: slots.readings.some(reading => (Number.isFinite(reading.sentAt) ? reading.sentAt : reading.at) >= moment) }), 5000, 200);
    const { id: graph, assets } = large;
    const complete = () => assetCounts(devnet.logSince(edgeB, offset), { graph, assets }).at(-1)?.missing === 0;
    // Whether a reading from now on shows an admission of the transfer in the slot, within the gap allowed.
    // None comes any more once edgeB has the whole graph.
    const transferResumes = async () => {
      const now = Date.now();
      return (await waitFor(() => {
        const all = admissions();
        const resumed = slots.readings.some(reading => (Number.isFinite(reading.sentAt) ? reading.sentAt : reading.at) >= now && slotHolder(reading, all, isTransfer).state === 'transfer');
        return { ok: resumed || complete(), resumed };
      }, ctx.transferGapMs ?? TRANSFER_GAP_MS, 200)).resumed;
    };
    for (let attempt = 1; attempt <= SHARE_ATTEMPTS; attempt += 1) {
      // The watches start before the report is created: it cannot be anywhere yet.
      let watches = [];
      const record = await io.share(edgeA, main, `edgeA while edgeB is busy ${attempt}`, {
        onStart: made => {
          const notBefore = Date.now();
          watches = [io.watch(io.pairs(caseId, made, [edgeB], 'swm', { everyMs: 250, notBefore })), io.watch(io.pairs(caseId, made, [curator], 'swm'))];
        },
      });
      shared.push(record);
      const pairs = await settled(watches);
      reportPairs.push(...pairs);
      const { received, window } = receipt(pairs.find(pair => pair.node === edgeB));
      if (received === null) break;
      await readingAfter(received);
      const log = devnet.logSince(edgeB, offset);
      const all = parseAdmissions(log);
      if (transferHeldThrough(window, slots.readings, all, isTransfer).held) break;
      // A receipt in a gap between two of the transfer's admissions is no sign
      // that the transfer ended: share again as soon as another admission holds
      // the slot, for it lasts a few seconds only, and stop only when none does
      // within the gap allowed.
      if (attempt === SHARE_ATTEMPTS || !(await transferResumes())) break;
    }
    const { promoted, pairs: promotionPairs } = await promoting;
    const until = Date.now();
    // One reading taken after the last check, so that the evidence reaches the window's end.
    await readingAfter(until);
    const judgedUntil = Date.now();
    // The reports can all be there while most of the large graph is missing: the
    // transfer is watched on until edgeB has all of it.
    await waitFor(() => ({ ok: complete() }), ctx.transferMs ?? TRANSFER_MS, 1000);
    const watchedUntil = Date.now();
    await slots.stop();
    const kept = join(devnet.dir, 'one-graph-promotion', ctx.stamp);
    mkdirSync(kept, { recursive: true });
    writeFileSync(join(kept, `node${edgeB.number}-${edgeB.role}.slot-readings.jsonl`), slots.readings.map(reading => JSON.stringify(reading)).join('\n'));

    const log = devnet.logSince(edgeB, offset);
    const all = parseAdmissions(log);
    // The reports are judged by what was there when they were through, the transfer by the end of its longer watch.
    const transferBy = moment => transferHistory(log, all, { isTransfer, graph, assets, readings: slots.readings, until: moment });
    const duringReports = transferBy(judgedUntil);
    const life = transferLifetime(duringReports);
    // What edgeB's receipts met. A report must land under a transfer admission,
    // dated by its quarter-second reads; a promotion's delivery, which needs the
    // slot itself, must have contended with the transfer for it, dated by its
    // watch's reads.
    const left = assetsMissing(duringReports);
    const syncAttempts = durableSyncAttempts(log, main.id);
    const met = pair => {
      const delivery = pair.kind !== 'swm';
      const { received, window } = receipt(pair);
      if (received === null) return { received };
      const through = transferHeldThrough(window, slots.readings, all, isTransfer);
      // A delivery may wait for the slot, and land, before the curator's answer: its window starts at edgeB's first try.
      const since = delivery ? contentionSince({ answeredAt: pair.from, requestedAt: pair.notBefore, attempts: syncAttempts }) : null;
      const held = delivery ? deliveryEvidence(transferContended(since, window?.after, slots.readings, all, isTransfer), through) : through;
      return { received, life, held, left, delivery };
    };
    const pairs = [...reportPairs, ...promotionPairs];
    const receipts = new Map(pairs.filter(pair => pair.node === edgeB).map(pair => [pair, met(pair)]));
    // One promotion that met the transfer and arrived during it shows that edgeB serves another graph meanwhile.
    const deliveredDuring = [...receipts].some(([pair, evidence]) => pair.kind === 'vm' && receivedDuring(evidence));
    // Of the shares, the last decides; an earlier one is noted. The other Edges'
    // pairs are ordinary delivery checks.
    const lastAttempt = reportPairs.findLast(pair => pair.node === edgeB);
    for (const pair of pairs) {
      const result = pairOutcome(pair, { boundMs: ctx.boundMs });
      const verdict = receipts.has(pair) ? busyReceiptOutcome(result, { ...receipts.get(pair), deliveredDuring }) : result;
      if (receipts.has(pair) && pair.kind === 'swm' && pair !== lastAttempt) report.note(`case ${caseId}: an earlier share: ${verdict.text}`);
      else report.record(caseId, verdict);
    }
    const whole = transferOutcome({
      still: transferStandstill(transferBy(watchedUntil)), allowedMs: ctx.standstillMs ?? STANDSTILL_MS, watchedMs: watchedUntil - subscribedAt,
    });
    report.record(caseId, { ...whole, text: `${edgeB.label}'s transfer of the large graph ${whole.text}` });
    const occupancy = transferOccupancy({ readings: slots.readings, admissions: all, isTransfer, from, until });
    const reserved = all.filter(admission => admission.reserved && admission.label.startsWith(`shared-memory:${main.id}:`) && admission.at >= from - 1000 && admission.at <= until);
    report.note(`case ${caseId}: the transfer ran ${life ? `${life.admissions} admission(s) from ${secs(life.from - subscribedAt)} s to ${secs(life.to - subscribedAt)} s after the subscribe` : 'no admission'}; in the window of ${secs(until - from)} s, ${occupancy.transfer} of ${occupancy.total} slot readings show it in the general slot; ${countLogLines(log, 'Sync backpressure rejected ', { from, until })} sync admission(s) refused, ${reserved.length} pull(s) of the graph in the reserved shared-memory slot`);
    return { shared, promoted };
  } finally {
    await Promise.allSettled([promoting]);
    await slots.stop();
  }
}
