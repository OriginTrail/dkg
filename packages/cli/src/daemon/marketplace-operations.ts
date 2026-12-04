// SPDX-License-Identifier: Apache-2.0

/**
 * The daemon's operations sold per call (OT-RFC-27): approved Graph Computer
 * operations (the marketplace package's calls.ts), each run by the node as one
 * of its own identities, `invokeAs`, with a buyer's inputs. A buyer is never
 * among an operation's callers: its signed request is what the call is paid
 * by, and the node calls the operation itself.
 *
 * - **The gate.** Read when the seller loads and at each tick (`describe`).
 *   An operation is sold only when its approval, and each of its child
 *   operations' approvals in turn:
 *     - is in force, of a TypeScript program, its children approved as it
 *       pins them;
 *     - names one of the node's own identities as its executor, and lets
 *       `invokeAs`, another, call it;
 *     - reads only through saved queries that run on Verifiable Memory: no
 *       SPARQL reads, which take raw SPARQL, and no asset creation, n8n or
 *       local model;
 *     - keeps its execution records in its executor's Working Memory;
 *     - takes at most the time a call has, less the margin a call keeps for
 *       the Graph Computer's own steps around the run (calls.ts): so its own
 *       limit always runs out first, and it takes at most 90 s;
 *   and each graph it reads may be sold, its executor can read it, and its
 *   program passes the Graph Computer's own checks before a run: the one
 *   approved, asking for no other tools, and compiled. It is compiled when
 *   read, so no call waits for the compiler.
 * - **What it runs.** Its definition names its program by its source's hash,
 *   and its grants: its saved query, its tools, its limits, and its children
 *   by what they run, not by their approvals' digests. Its executor, callers
 *   and revision are left out: sellers with the same approval share a service
 *   id, and a re-approval that changes nothing that runs keeps it. A call runs
 *   only while the approval runs what was sold.
 * - **A call** is one invocation, its id a UUID from the call's request
 *   digest, so a repeated request is the same execution, which the Graph
 *   Computer answers from its record and never runs twice. A repeat whose
 *   answer the seller no longer keeps, as after a restart, is answered from
 *   that record, and nothing runs.
 * - **A failure.** When the program itself fails on the call (its host says
 *   so: it threw, broke its bounds or ran out of its time, with no call it
 *   made failing in its run), the answer is the fixed `OPERATION_FAILED`,
 *   paid as any other since the program ran, and nothing of how it failed is
 *   passed on. A repeat gets it again from the execution's failed status.
 *   Any other failure is the seller's: the call is refused, to retry, and
 *   nothing is signed.
 */
import { ethers } from 'ethers';
import type { DKGAgent } from '@origintrail-official/dkg-agent';
import { decodeQueryCatalogBindings, type QueryCatalogItem } from '@origintrail-official/dkg-core/query-catalog';
import { ExecutionReceiptJournal, type SemanticProgramBinding, type SemanticRuntimeConfig } from '@origintrail-official/dkg-semantic-runtime';
import {
  CALL_LIMITS,
  CallAnswerGone,
  CallRefused,
  OPERATION_FAILED,
  callServiceIdOf,
  graphOperationServiceIdOf,
  grantsDigestOf,
  type CallBackend,
  type OperationChild,
  type OperationGrants,
  type OperationOutput,
} from '@origintrail-official/dkg-marketplace';
import { SemanticProgramError, invokeBoundSemanticProgram, type ConfiguredSemanticRuntimeService } from '../semantic-runtime.js';
import { MAX_PROGRAM_COMPOSITION_DEPTH, walkPinnedApprovals } from '../semantic-runtime-child-authority.js';
import { programBindingDigest } from '../semantic-runtime-program-bindings.js';
import { findSavedQuery } from '../semantic-runtime-query-adapter.js';
import { assertSemanticQueryDefinition } from '../semantic-runtime-query-pins.js';
import { validateTypeScriptProgram } from '../semantic-runtime-typescript-execution.js';
import type { StoredSemanticProgram } from '../semantic-runtime-types.js';
import { hashParts } from '../semantic-runtime-values.js';
import { graphSellable } from './marketplace-calls.js';
import { readContextGraphQueryCatalogBindings } from './query-catalog-service.js';

/** An operation a call service sells: its graph and IRI, the node's own identity it runs as, and the time a call has. */
export interface OperationTerms {
  contextGraphId: string;
  operationIri: string;
  invokeAs: string;
  timeoutMs: number;
}

/** The node's Graph Computer as it is now: it can stop, and its approvals change. */
export interface GraphComputerAccess {
  runtime(): ConfiguredSemanticRuntimeService | null;
  config(): SemanticRuntimeConfig | undefined;
}

/** An operation the gate passed: what it runs, and its approval and each of its children's, its own first. */
export interface GatedOperation {
  grants: OperationGrants;
  grantsDigest: string;
  approvals: SemanticProgramBinding[];
}

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const byCodePoints = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * The gate on an operation's approval and its children's, as `approvals` hold them (the module comment): what it
 * runs, or why it cannot be sold. It reads the approvals and the node's own identities only. The tree is walked as the
 * Graph Computer walks it (`walkPinnedApprovals`): the checks here are the marketplace's.
 */
export function gateOperation(
  node: { getLocalAgentMode(address: string): unknown },
  approvals: readonly SemanticProgramBinding[],
  terms: OperationTerms,
): GatedOperation | { refused: string } {
  const own = (address: string) => node.getLocalAgentMode(address) === 'custodial';
  if (!own(terms.invokeAs)) return { refused: `${terms.invokeAs} is not an identity of this node` };
  const root = approvals.find((a) => a.contextGraphId === terms.contextGraphId && a.operationIri === terms.operationIri);
  if (!root) return { refused: `${terms.operationIri} is not approved` };
  const passed: SemanticProgramBinding[] = [];
  const tooDeep = `its child operations nest over ${MAX_PROGRAM_COMPOSITION_DEPTH} deep`;
  // Each operation the gate passes gives what it runs, and how many levels it nests, itself one: one that many call is gated once.
  const walk = walkPinnedApprovals<Omit<GatedOperation, 'approvals'> & { levels: number }, string>(approvals, root, {
    enter(approval) {
      const operation = approval.operationIri;
      if (!approval.enabled) return `${operation} is not approved`;
      if (!own(approval.executorAgentAddress)) return `${operation} runs as an identity that is not this node's`;
      if (!approval.allowedCallerAgentAddresses.some((caller) => same(caller, terms.invokeAs))) return `${operation} does not let ${terms.invokeAs} call it`;
      if (approval.sparqlRead) return `${operation} may read with SPARQL of its own`;
      if (approval.assetCreation || approval.n8n || approval.localLlm) return `${operation} may create assets, or call n8n or the local model`;
      if ((approval.executionLayer ?? 'wm') !== 'wm') return `${operation} keeps its execution records outside Working Memory`;
      const program = approval.typescript;
      if (!program) return `${operation} is not a TypeScript program`;
      const [margin, needed] = [CALL_LIMITS.operationTimeMarginMs, program.timeoutMs + CALL_LIMITS.operationTimeMarginMs];
      if (needed > terms.timeoutMs) {
        const fix = needed <= CALL_LIMITS.maxTimeoutMs ? `its call service's timeoutMs must be at least ${needed}` : `a call may take at most ${CALL_LIMITS.maxTimeoutMs} ms`;
        return `${operation} may take ${program.timeoutMs} ms, which leaves less than ${margin} ms of the ${terms.timeoutMs} ms a call has: ${fix}`;
      }
      passed.push(approval);
      return undefined;
    },
    reach({ parent, pin, approval: child, pinned, ancestors, walked }) {
      if (!child || child.program.programIri !== pin.programIri || !pinned()) return `${parent.operationIri} calls ${pin.operationIri}, which is not approved as it pins`;
      // Each approval pins its children by their digests, so no child calls back up: they only nest, as deep as the Graph Computer runs them.
      const depth = ancestors.length;
      if (walked) return depth + walked.result.levels > MAX_PROGRAM_COMPOSITION_DEPTH ? tooDeep : undefined;
      return depth >= MAX_PROGRAM_COMPOSITION_DEPTH ? tooDeep : undefined;
    },
    leave(approval, gatedChildren) {
      const program = approval.typescript!;
      const children: OperationChild[] = gatedChildren.map(({ pin, approval: child, result }) =>
        ({ operationIri: pin.operationIri, programIri: child.program.programIri, sourceHash: child.program.sourceHash, grantsDigest: result.grantsDigest }));
      const query = approval.query;
      const grants: OperationGrants = {
        ...(query ? { query: { selector: query.selector, queryIri: query.queryIri, definitionSha256: query.definitionSha256, outputSchemaSha256: query.outputSchemaSha256 } } : {}),
        tools: [...(program.requiredTools ?? [])].sort(byCodePoints),
        maxCalls: program.maxCalls,
        maxConcurrency: program.maxConcurrency,
        timeoutMs: program.timeoutMs,
        children: children.sort((a, b) => byCodePoints(a.operationIri, b.operationIri) || byCodePoints(a.programIri, b.programIri)),
      };
      const levels = gatedChildren.reduce((most, { result }) => Math.max(most, result.levels + 1), 1);
      return { grants, grantsDigest: grantsDigestOf(grants), levels };
    },
  });
  return 'refused' in walk ? { refused: walk.refused } : { grants: walk.result.grants, grantsDigest: walk.result.grantsDigest, approvals: passed };
}

/** The service id of what an operation the gate passed runs. */
export function serviceIdOf(gated: GatedOperation, terms: Pick<OperationTerms, 'contextGraphId' | 'operationIri'>): string {
  const { programIri, sourceHash } = gated.approvals[0]!.program;
  return graphOperationServiceIdOf({ contextGraphId: terms.contextGraphId, operationIri: terms.operationIri, programIri, sourceHash, grantsDigest: gated.grantsDigest });
}

/**
 * Why an operation the gate passed cannot be sold now, or `null`: a graph it reads that the node may not sell or its
 * executor cannot read, or a saved query that is not the one approved or does not run on Verifiable Memory.
 */
async function unsellable(node: DKGAgent, approvals: readonly SemanticProgramBinding[], signal?: AbortSignal): Promise<string | null> {
  for (const approval of approvals) {
    const { contextGraphId: graph, executorAgentAddress: executor, operationIri, query } = approval;
    if (!(await graphSellable(node, graph, signal))) return `${graph} is not a graph this node may sell`;
    for (const read of new Set([graph, approval.program.contextGraphId])) {
      if (!(await node.canReadContextGraph(read, { callerAgentAddress: executor, allowSubscriptionFallback: false }))) {
        return `${operationIri} runs as an identity that cannot read ${read}`;
      }
    }
    if (!query) continue;
    const rows = await readContextGraphQueryCatalogBindings(node, graph, {
      callerAgentAddress: executor, priority: 'background', source: 'marketplace.call-service.catalog', signal,
    });
    let item: QueryCatalogItem | undefined;
    try {
      item = findSavedQuery(decodeQueryCatalogBindings(rows, { contextGraphId: graph }), query.selector);
      if (item) assertSemanticQueryDefinition([query], query.selector, item);
    } catch {
      item = undefined;
    }
    if (!item) return `${operationIri} may run a saved query that is not the one approved`;
    if (item.view !== 'verifiable-memory') return `${operationIri} may run a saved query that does not run on Verifiable Memory`;
  }
  return null;
}

/**
 * The compiles of the node's sold programs, one at a time across its operations, whose definitions are read all at
 * once: the compiler takes two at once, so a read never finds it busy, and one is left for a call. Only the compile
 * waits its turn: each program's source is read, and checked, beside the others', so one that is slow to read holds
 * no other operation back.
 */
let compiling: Promise<void> = Promise.resolve();
function oneAtATime<T>(work: () => Promise<T>): Promise<T> {
  const turn = compiling.then(work);
  compiling = turn.then(() => undefined, () => undefined);
  return turn;
}

/**
 * An approval's program, as the Graph Computer checks it before each run: the one approved, asking for no other tools,
 * and compiled. Why it cannot run, when it cannot; a read or a compiler that fails for its own reasons throws, as does
 * a read the seller stopped (`signal`), whose compile, still waiting its turn, then never starts.
 */
async function programOf(
  node: DKGAgent,
  runtime: ConfiguredSemanticRuntimeService,
  approval: SemanticProgramBinding,
  signal?: AbortSignal,
): Promise<StoredSemanticProgram | string> {
  const host = runtime.typescript;
  // Its compiler, taken in turn (`oneAtATime`): the source is read, and checked, beside the others'.
  const compile = (source: string) => oneAtATime(() => {
    signal?.throwIfAborted();
    return host!.compile(source);
  });
  const compiler = host ? { typescript: { compile } } : {};
  try {
    return await validateTypeScriptProgram(node, compiler, approval, async () => {});
  } catch (err) {
    if (!(err instanceof SemanticProgramError)) throw err;
    if (err.code === 'PROGRAM_BINDING_MISMATCH') return 'is not the one approved';
    // The compiler's failures that are not the program's own (busy, stopped, out of time): read again next tick.
    if (err.code === 'PROGRAM_COMPILATION_FAILED' && !err.doesNotCompile) throw err;
    return `cannot run: ${err.code}`;
  }
}

/** A call's invocation id: a version-8 UUID from its request digest, so a repeated request is the same execution. */
export function invocationIdOf(requestDigest: string): string {
  const bytes = ethers.getBytes(ethers.keccak256(ethers.concat([ethers.toUtf8Bytes('dkg-call-invocation:'), requestDigest]))).slice(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x80;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = ethers.hexlify(bytes).slice(2);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * A served call's answer, from its execution record: its outputs, or `OPERATION_FAILED` when it failed, since only a
 * served call is repeated, and one served whose execution failed was paid as that answer. `CallAnswerGone` when the
 * record holds neither, or is of another graph.
 */
function recordedAnswer(runtime: ConfiguredSemanticRuntimeService, contextGraphId: string, invocationId: string): OperationOutput {
  const executionIri = `urn:sr:execution:${invocationId}`;
  const execution = runtime.store.execution(executionIri);
  if (execution?.status === 'failed' && execution.partitionId === hashParts([contextGraphId])) return OPERATION_FAILED;
  const receipt = execution?.status === 'completed' ? new ExecutionReceiptJournal(runtime.store, executionIri).terminal : undefined;
  if (!receipt || receipt.contextGraphId !== contextGraphId) throw new CallAnswerGone('the call\'s execution record is gone');
  return receipt.outputs;
}

/** A call service's backend for an approved operation of the node's Graph Computer (the module comment). */
export function graphOperationBackend(node: DKGAgent, terms: OperationTerms, graphComputer: GraphComputerAccess, log?: (message: string) => void): CallBackend {
  let refused: string | undefined;
  const cannotSell = (why: string): null => {
    if (why !== refused) log?.(`[marketplace] ${terms.operationIri} cannot be sold: ${why}`);
    refused = why;
    return null;
  };
  return {
    async describe(signal) {
      const [runtime, config] = [graphComputer.runtime(), graphComputer.config()];
      if (!runtime || !config) return cannotSell('the Graph Computer is off');
      const gated = gateOperation(node, config.programBindings ?? [], terms);
      if ('refused' in gated) return cannotSell(gated.refused);
      const why = await unsellable(node, gated.approvals, signal);
      if (why) return cannotSell(why);
      const approval = gated.approvals[0]!;
      let program: StoredSemanticProgram | undefined;
      for (const each of gated.approvals) {
        const checked = await programOf(node, runtime, each, signal);
        if (typeof checked === 'string') return cannotSell(`${each === approval ? 'its program' : `the program of ${each.operationIri}`} ${checked}`);
        program ??= checked;
      }
      refused = undefined;
      return {
        kind: 'graph-operation', contextGraphId: terms.contextGraphId, operationIri: terms.operationIri, programIri: approval.program.programIri,
        sourceHash: approval.program.sourceHash, grants: gated.grants, grantsDigest: gated.grantsDigest,
        name: program!.label ?? terms.operationIri, ...(program!.description ? { description: program!.description } : {}),
      };
    },
    async recall(call) {
      // A served call's answer, from its execution record alone: whatever the approval is now, sold or not.
      const runtime = graphComputer.runtime();
      if (!runtime) throw new Error('the Graph Computer is off');
      return recordedAnswer(runtime, terms.contextGraphId, invocationIdOf(call.requestDigest));
    },
    async run(definition, inputs, limits, call) {
      // The call's time, from when the seller asked: its checks below take of it, and its run must fit what is left.
      const deadline = Date.now() + limits.timeoutMs;
      const [runtime, config] = [graphComputer.runtime(), graphComputer.config()];
      if (!runtime || !config) throw new Error('the Graph Computer is off');
      const invocationId = invocationIdOf(call.requestDigest);
      if (call.repeat) return recordedAnswer(runtime, terms.contextGraphId, invocationId);
      // The approval as it is now, if it still runs what was sold: whatever else changed in it, the call runs that.
      const gated = gateOperation(node, config.programBindings ?? [], terms);
      if ('refused' in gated || serviceIdOf(gated, terms) !== callServiceIdOf(definition)) throw new Error('its approval no longer runs what was sold');
      // Each graph it reads may still be sold, as when it was read: one whose owner or policy changed since is not.
      for (const graph of new Set(gated.approvals.map((a) => a.contextGraphId))) {
        if (!(await graphSellable(node, graph, limits.signal))) throw new Error(`${graph} is no longer a graph this node may sell`);
      }
      const approval = gated.approvals[0]!;
      // Nothing starts once the seller stopped waiting, nor a run that could outlast the call: its own time must be left.
      // Checked here, and by the Graph Computer again just before the program starts, after its own admission checks.
      const startBy = deadline - approval.typescript!.timeoutMs;
      if (limits.signal.aborted || Date.now() > startBy) throw new Error('too little of the call\'s time is left for its run');
      try {
        const result = await invokeBoundSemanticProgram(node, runtime, terms.contextGraphId, terms.operationIri, invocationId, config, terms.invokeAs, {
          inputs: inputs as unknown[], expectedBindingDigest: programBindingDigest(approval), startBy, signal: limits.signal,
          // Its saved queries, and its children's, join per asset, as a sold saved query does, whatever the node's own
          // setting: one service id, one answer to the same data, from any seller.
          querySemantics: 'per-asset',
        });
        return result.outputs ?? [];
      } catch (err) {
        if (!(err instanceof SemanticProgramError)) throw err;
        // The program itself failed on the call: it ran, so the answer is paid, the same each time, and says nothing of how.
        if (err.programFailed) return OPERATION_FAILED;
        if (err.code === 'INVALID_PROGRAM_INPUTS') throw new CallRefused('BadRequest', 'the inputs are not a bounded JSON array');
        throw err;
      }
    },
  };
}
