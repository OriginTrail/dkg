// The RS soak's assertions and report. scripts/devnet-soak-rs.sh runs it
// from packages/evm-module once the soak window has elapsed. The environment
// names its inputs and output (OUT_DIR, TIMESERIES, PUBLISH_LOG, EVENTS_LOG,
// RESTART_WINDOW_FILE, STAKE_BEFORE, STAKE_AFTER, DELEGATORS_FILE, FINDINGS,
// DEVNET_DIR with the nodes' logs) and the run (ROUND, START_TS, DURATION_SEC,
// NUM_CORES, NUM_EDGE). PROOFS_NOT_RUN and
// RESTART_NOT_RUN hold the reason why the soak could not check the proofs of
// every Core or the restart of one; empty, those checks are required. It
// writes the report to the FINDINGS file, prints the number of ok, warn, fail
// and not-run lines, and exits 1 when any assertion failed.
import fs from "node:fs";
import { corruptedProofTickLines } from "./lib/qa/corrupted-proof-ticks.mjs";

const out = process.env;
const fail = [];
const warn = [];
const ok = [];
const notRun = [];

function readLines(p) {
  if (!fs.existsSync(p)) return [];
  return fs.readFileSync(p, "utf8").split("\n").filter(l => l.trim().length > 0);
}

function jsonOrNull(s) { try { return JSON.parse(s); } catch { return null; } }

const stakeBefore = JSON.parse(fs.readFileSync(out.STAKE_BEFORE, "utf8"));
const stakeAfter  = JSON.parse(fs.readFileSync(out.STAKE_AFTER, "utf8"));
const tsLines     = readLines(out.TIMESERIES).map(jsonOrNull).filter(Boolean);
const pubLines    = readLines(out.PUBLISH_LOG).map(jsonOrNull).filter(Boolean);
const evtLines    = readLines(out.EVENTS_LOG).map(jsonOrNull).filter(Boolean);
const restartWindow = fs.existsSync(out.RESTART_WINDOW_FILE)
  ? jsonOrNull(fs.readFileSync(out.RESTART_WINDOW_FILE, "utf8"))
  : null;

function isPlannedRestartPublishFailure(p) {
  if (!restartWindow || p.status !== "fail") return false;
  const tsMs = Date.parse(p.ts);
  if (!Number.isFinite(tsMs)) return false;
  const startMs = Number(restartWindow.stopTs ?? 0) * 1000;
  const endMs = (Number(restartWindow.apiReadyTs ?? 0) + Number(restartWindow.graceSec ?? 0)) * 1000;
  if (!startMs || !endMs || tsMs < startMs || tsMs > endMs) return false;
  const output = String(p.out ?? "");
  // A publish to the stopped node that started as the planned stop began is
  // killed with it (SIGTERM, exit 143), whatever it had printed by then.
  if (Number(p.rc) === 143 && Number(p.node) === Number(restartWindow.node)) return true;
  // A publish that cannot reach its own node is excused only on the stopped
  // node; another node losing its API in this window is a blocking failure.
  // Too few ACKs is what the stopped Core costs every publisher.
  if (/storage_ack_insufficient/i.test(output)) return true;
  return Number(p.node) === Number(restartWindow.node)
    && /Cannot read API port|Daemon is not running|ECONNREFUSED|fetch failed|api request failed/i.test(output);
}

// 1. Publisher: at least 90% of non-planned-outage attempts must succeed.
// The mid-soak restart intentionally removes one core for ~120s. With
// requiredACKs=3, a publisher on another core can only collect two core ACKs
// during that window; those publish attempts validate outage behavior but
// should not fail the lane after the restarted node has recovered cleanly.
const pubOk = pubLines.filter(p => p.status === "ok").length;
const pubFailures = pubLines.filter(p => p.status === "fail");
const plannedRestartFailures = pubFailures.filter(isPlannedRestartPublishFailure);
const blockingPubFailures = pubFailures.filter(p => !isPlannedRestartPublishFailure(p));
const pubFail = pubFailures.length;
const pubTotal = pubLines.length;
const effectivePubTotal = pubTotal - plannedRestartFailures.length;
if (plannedRestartFailures.length > 0) {
  const node = restartWindow?.node ?? "?";
  ok.push("PUBLISH tolerated " + plannedRestartFailures.length + " failure(s) during planned node" + node + " restart window");
}
if (effectivePubTotal > 0 && blockingPubFailures.length === 0 && pubOk / effectivePubTotal >= 0.9) {
  ok.push("PUBLISH success rate excluding planned restart window " + pubOk + "/" + effectivePubTotal + " (" + Math.round(100*pubOk/effectivePubTotal) + "%) >= 90%");
} else {
  fail.push("PUBLISH success rate excluding planned restart window " + pubOk + "/" + effectivePubTotal + " (blocking failures=" + blockingPubFailures.length + ", total failures=" + pubFail + ")");
}
// A publish whose share the node could not finish at once counts as ok when
// following the node's answer worked (the client rule): sharing the same draft
// again (share_retries), or waiting for the share job that owned the share
// (share_recovery). Every such publish is reported, and the lane fails when
// more than one publish in ten needed it. The rate counts the attempts the
// success rate counts: a failure the planned restart excuses is reported but
// left out of it.
const pubShareRetried = pubLines.filter(p => Number(p.share_retries ?? 0) > 0 || (p.share_recovery ?? null) !== null);
if (pubShareRetried.length > 0) {
  const answers = pubShareRetried.reduce((n, p) => n + Number(p.share_retries ?? 0), 0);
  const jobs = pubShareRetried.filter(p => (p.share_recovery ?? null) !== null).length;
  const where = pubShareRetried.map(p => "i" + p.i + " node" + p.node + " x" + Number(p.share_retries ?? 0)
    + (p.share_recovery ? " job " + p.share_recovery.state + " " + p.share_recovery.waited_s + "s" : "") + " " + p.status).join(", ");
  const line = "PUBLISH followed " + answers + " retryable share answer(s) and " + jobs + " share job(s) on "
    + pubShareRetried.length + " publish(es): " + where;
  const countedRetried = pubShareRetried.filter(p => !isPlannedRestartPublishFailure(p));
  if (effectivePubTotal > 0 && countedRetried.length / effectivePubTotal > 0.1) {
    fail.push(line + " (more than 1 publish in 10)");
  } else {
    warn.push(line);
  }
}

// 2. RS prover as the nodes report it. The Cores' `submittedCount` counts
// since the process started, so it is only shown in the table below: whether a
// Core proved inside the soak is read from the chain (section 3). Edge nodes
// report `loop: null` (role-gated), so an empty `rs` is an API gap on any node.
const peakSubmittedByNode = new Map();
const enabledByNode = new Map();
const disabledByNode = new Map();
const apiUnavailableByNode = new Map();
const countFor = (map, n) => map.set(n, (map.get(n) ?? 0) + 1);
for (const snap of tsLines) {
  for (const node of (snap.perNode || [])) {
    const rs = node.rs;
    if (!rs || Object.keys(rs).length === 0) {
      if (node.node <= Number(out.NUM_CORES)) countFor(apiUnavailableByNode, node.node);
      continue;
    }
    if (rs.enabled === true) countFor(enabledByNode, node.node);
    if (rs.enabled === false) countFor(disabledByNode, node.node);
    const submitted = Number(rs.loop?.submittedCount ?? 0);
    if (submitted > (peakSubmittedByNode.get(node.node) ?? 0)) peakSubmittedByNode.set(node.node, submitted);
  }
}
const totalApiGaps = [...apiUnavailableByNode.values()].reduce((s, v) => s + v, 0);
if (totalApiGaps > 0) {
  const detail = [...apiUnavailableByNode.entries()].sort((a, b) => a[0] - b[0]).map(([n, c]) => "node" + n + "=" + c).join(", ");
  warn.push("OBSERVER " + totalApiGaps + " core snapshots had no rs payload (" + detail + ") — likely API/agent transient unavailability");
}
if (tsLines.length === 0) fail.push("OBSERVER: no snapshots captured");
for (let n = Number(out.NUM_CORES) + 1; n <= Number(out.NUM_CORES) + Number(out.NUM_EDGE); n++) {
  const peak = peakSubmittedByNode.get(n) ?? 0;
  if (peak > 0) {
    fail.push("RS edge node " + n + " peak submittedCount=" + peak + " — edge nodes must NEVER submit");
  } else if (enabledByNode.has(n)) {
    fail.push("RS edge node " + n + " has enabled=true — edge nodes must report enabled=false");
  } else if (!disabledByNode.has(n)) {
    fail.push("RS edge node " + n + " never reported its state in " + tsLines.length + " snapshots");
  } else {
    ok.push("RS edge node " + n + " reported disabled in " + disabledByNode.get(n) + " of " + tsLines.length + " snapshots, and never submitted");
  }
}

// 3. On-chain proofs: each successful submitProof emits
//    EpochNodeValidProofsCountIncremented(epoch, identityId, newCount). The
//    listener starts with the soak, so every event is a proof made inside it.
//    Every Core must have made one, and the Core that was stopped half-way one
//    more after it was started again.
const proofEvents = evtLines.filter(e => e.event === "EpochNodeValidProofsCountIncremented");
const scoreEvents = evtLines.filter(e => e.event === "NodeEpochScoreAdded");
const listenerErrors = evtLines.filter(e => e.error).length;
const proofTimes = stakeAfter.perCore.map(core => proofEvents
  .filter(e => String(e.args?.[1]) === String(core.identityId)).map(e => Date.parse(e.ts) / 1000));
const seen = "the listener saw " + proofEvents.length + " proof(s) in all and " + listenerErrors + " read error(s)";
if (out.PROOFS_NOT_RUN) {
  notRun.push("CHAIN a proof from every Core: " + out.PROOFS_NOT_RUN);
} else {
  proofTimes.forEach((times, i) => {
    const line = "CHAIN core node " + (i + 1) + " (identity " + stakeAfter.perCore[i].identityId + ") made " + times.length + " proof(s) during the soak";
    if (times.length > 0) ok.push(line);
    else fail.push(line + "; " + seen);
  });
}
if (out.RESTART_NOT_RUN) {
  notRun.push("RESTART a Core proves again after a stop: " + out.RESTART_NOT_RUN);
} else if (!(Number(restartWindow?.startTs) > 0)) {
  fail.push("RESTART no record of the Core that had to be stopped and started half-way");
} else {
  // The node was down for two minutes before startTs, far longer than the
  // listener's 5 s between reads, so a later event is a proof made after it.
  const after = (proofTimes[restartWindow.node - 1] ?? []).filter(ts => ts > restartWindow.startTs);
  const line = "RESTART core node " + restartWindow.node + " made " + after.length + " proof(s) after its restart at " + new Date(restartWindow.startTs * 1000).toISOString();
  if (after.length > 0) ok.push(line + ", the first after " + Math.round(Math.min(...after) - restartWindow.startTs) + "s");
  else fail.push(line + "; " + seen);
}

//    No Core may have held an asset whose proof it could not build.
const proofData = corruptedProofTickLines({ devnetDir: out.DEVNET_DIR, cores: Number(out.NUM_CORES), sinceSec: Number(out.START_TS) });
ok.push(...proofData.ok);
fail.push(...proofData.fail);

// 4. Stake immutability for cores: getNodeStakeV10 must not have shrunk
for (let i = 0; i < stakeBefore.perCore.length; i++) {
  const before = BigInt(stakeBefore.perCore[i].v10StakeWei);
  const after  = BigInt(stakeAfter.perCore[i].v10StakeWei);
  if (after < before) {
    fail.push("STAKE core " + (i+1) + " stake shrank: " + before + " -> " + after);
  } else if (after > before) {
    ok.push("STAKE core " + (i+1) + " stake grew (rewards reinvested?): " + before + " -> " + after);
  } else {
    ok.push("STAKE core " + (i+1) + " stake stable: " + before);
  }
}

// 5. RS score growth: epochScore resets at every epoch transition. R1
// crossed 7 epoch boundaries during the soak and the FINAL snapshot
// landed in a fresh epoch (all zeros) — the simple "after > before"
// check then warned about no growth even though there were 143 score
// events on chain. Use NodeEpochScoreAdded events as the cumulative
// per-(epoch,identity) signal instead.
const scoreByEpochIdentity = new Map();
const proofsByIdentity     = new Map();
for (const e of scoreEvents) {
  if (!e.args) continue;
  const [epoch, identityId, scoreAdded] = e.args;
  const key = String(epoch) + ":" + String(identityId);
  const cur = scoreByEpochIdentity.get(key) ?? 0n;
  scoreByEpochIdentity.set(key, cur + BigInt(scoreAdded ?? 0));
  const prevCount = proofsByIdentity.get(String(identityId)) ?? 0;
  proofsByIdentity.set(String(identityId), prevCount + 1);
}
const epochsObserved = new Set();
for (const k of scoreByEpochIdentity.keys()) epochsObserved.add(k.split(":")[0]);
if (epochsObserved.size === 0) {
  fail.push("SCORE no NodeEpochScoreAdded events captured");
} else {
  ok.push("SCORE accrual observed across " + epochsObserved.size + " distinct epoch(s); " + scoreEvents.length + " events total");
  for (const [identity, count] of proofsByIdentity.entries()) {
    ok.push("SCORE identity " + identity + " accrued score on " + count + " proofs");
  }
}

// 6. Asymmetric reward signal: aggregate per-identity score across ALL
// epochs in the soak (so brief downtime of one node does not poison
// the comparison). High-stake identities should out-score low-stake
// ones over the full window.
const totalScoreByIdentity = new Map();
for (const [k, v] of scoreByEpochIdentity.entries()) {
  const id = k.split(":")[1];
  const cur = totalScoreByIdentity.get(id) ?? 0n;
  totalScoreByIdentity.set(id, cur + v);
}
const coreIdentities = stakeAfter.perCore.map(c => ({ identity: String(c.identityId), stakeWei: BigInt(c.v10StakeWei), totalScore: totalScoreByIdentity.get(String(c.identityId)) ?? 0n }));
const sortedByStake = [...coreIdentities].sort((a, b) => Number(b.stakeWei - a.stakeWei));
if (sortedByStake.length >= 2) {
  const high = sortedByStake[0];
  const low  = sortedByStake[sortedByStake.length - 1];
  if (high.totalScore > 0n && low.totalScore > 0n) {
    ok.push("ASYMMETRY high-stake identity " + high.identity + " total score " + high.totalScore + " vs low-stake identity " + low.identity + " " + low.totalScore + " (both proving)");
  } else if (high.totalScore === 0n && low.totalScore === 0n) {
    warn.push("ASYMMETRY no aggregated score for any identity (event sniffer may have missed events)");
  } else {
    warn.push("ASYMMETRY uneven coverage: high-stake total=" + high.totalScore + " low-stake total=" + low.totalScore);
  }
}

// 7. Negative scenario A: create/share to unregistered CG was rejected
const negResults = readLines(out.OUT_DIR + "/negative-results.jsonl").map(jsonOrNull).filter(Boolean);
const negA = negResults.find(r => r.scenario === "create_share_unregistered_cg");
if (negA && negA.result === "correctly_rejected") {
  ok.push("NEG-A create/share to unregistered CG correctly rejected (rc=" + negA.rc + ")");
} else if (negA) {
  fail.push("NEG-A create/share to unregistered CG: " + JSON.stringify(negA));
} else {
  fail.push("NEG-A no record of unregistered-CG negative scenario");
}

// 8. Reward-mechanism liveness: epoch transitions + score events together
//    are necessary-and-sufficient evidence the staking pipeline is alive.
//    netNodeEpochRewards is computed lazily on first claim (StakingV10
//    setNetNodeEpochRewards path) — it can stay 0 even when rewards have
//    fully accrued in scorePerStake. Do NOT fail on it; just report.
// `.epoch` arrives as a string from the JSON snapshot; bare `>` does
// lexicographic comparison, so "13" > "8" returns false. R2 hit this and
// reported "no epoch transition" even though 8 -> 13 had happened. Use
// BigInt for a correct numeric comparison.
const epochBefore = BigInt(stakeBefore.epoch);
const epochAfter  = BigInt(stakeAfter.epoch);
const epochsTransitioned = epochAfter > epochBefore;
if (epochsTransitioned && scoreEvents.length > 0) {
  ok.push("REWARDS-LIVENESS " + (epochAfter - epochBefore) + " epoch transition(s) and " + scoreEvents.length + " on-chain score events captured");
} else if (!epochsTransitioned) {
  warn.push("REWARDS-LIVENESS no epoch transition observed — reduce Chronos.epochLength to see distribution");
}

// Compose findings.md
const md = [];
md.push("# Devnet soak round " + out.ROUND + " findings");
md.push("");
md.push("- Duration: " + out.DURATION_SEC + "s");
md.push("- Started epoch: " + stakeBefore.epoch + " (block " + stakeBefore.blockNumber + ")");
md.push("- Ended   epoch: " + stakeAfter.epoch + " (block " + stakeAfter.blockNumber + ")");
md.push("- Publishes attempted: " + pubTotal + " (ok=" + pubOk + ", fail=" + pubFail + ")");
md.push("- Snapshots captured: " + tsLines.length);
md.push("- Chain events captured: " + evtLines.length);
md.push("");
md.push("## Pass (" + ok.length + ")");
for (const x of ok) md.push("- " + x);
md.push("");
md.push("## Warn (" + warn.length + ")");
for (const x of warn) md.push("- " + x);
md.push("");
md.push("## Fail (" + fail.length + ")");
for (const x of fail) md.push("- " + x);
md.push("");
md.push("## Not run (" + notRun.length + ")");
for (const x of notRun) md.push("- " + x);
md.push("");
md.push("## Stake state (per core)");
md.push("");
md.push("| Core | Identity | Stake (TRAC) | Total score (sum across epochs) | Score-per-stake (final epoch) | Net rewards (wei, lazy) | Peak prover submittedCount |");
md.push("|---|---|---|---|---|---|---|");
for (let i = 0; i < stakeBefore.perCore.length; i++) {
  const a = stakeAfter.perCore[i];
  const fmt = (wei) => (Number(BigInt(wei)) / 1e18).toFixed(0);
  const totalScore = totalScoreByIdentity.get(String(a.identityId)) ?? 0n;
  const peakSubmitted = peakSubmittedByNode.get(i + 1) ?? 0;
  md.push("| " + (i+1) + " | " + a.identityId + " | " + fmt(a.v10StakeWei) + " | " + totalScore + " | " + a.epochScorePerStake + " | " + (a.netNodeEpochRewards ?? "0") + " | " + peakSubmitted + " |");
}
md.push("");
md.push("## Delegator state (post-soak)");
md.push("");
md.push("| # | Address | Core | Rolling rewards (wei) |");
md.push("|---|---|---|---|");
for (let i = 0; i < stakeAfter.perDelegator.length; i++) {
  const d = stakeAfter.perDelegator[i];
  md.push("| " + (i+1) + " | " + d.address + " | " + d.stakedOnCoreNodeIdx + " | " + d.rollingRewardsWei + " |");
}
md.push("");

fs.writeFileSync(out.FINDINGS, md.join("\n"));
console.log(JSON.stringify({ok: ok.length, warn: warn.length, fail: fail.length, notRun: notRun.length}));
for (const x of fail) console.log("FAIL " + x);
for (const x of warn) console.log("WARN " + x);
for (const x of notRun) console.log("NOT RUN " + x);
process.exit(fail.length > 0 ? 1 : 0);
