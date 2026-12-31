// SPDX-License-Identifier: Apache-2.0

/**
 * Call services (OT-RFC-27): a seller's pinned piece of work, with typed
 * inputs and a JSON output, sold at one price per call. Its budgets are of the
 * query class; its unit is `call`, and a served call is one unit.
 *
 * **What is sold.** A kind of call names what runs:
 *   - a saved query from a context graph's query catalog (`catalog-query`):
 *     its SPARQL runs on the graph's Verifiable Memory, with the buyer's values
 *     for its typed parameters. No SPARQL crosses the wire, only those values.
 *     The query's IRI is computed from every field of its definition, so one
 *     IRI is one exact query: an offer carries the definition, and a buyer
 *     drops one that does not compute to the IRI it names;
 *   - an approved Graph Computer operation (`graph-operation`): a TypeScript
 *     program its graph's owner approved, run by the seller with the buyer's
 *     inputs, a JSON array. Its definition names the program by its source's
 *     hash, and what the approval lets it run (`OperationGrants`): its saved
 *     query, its tools, its limits, and the operations it calls, each by what
 *     it runs. Not who runs it or may call it, nor the approval's revision.
 *     Its output is its outputs, or, when the program itself failed on the
 *     call, one fixed answer (`OPERATION_FAILED`): paid as any other, since
 *     the program ran, and the same each time, so a repeat gets it again.
 *
 * **Its service id** is keccak256 of JSON: `["dkg-call", "catalog-query",
 * IRI]`, so every seller of one saved query serves one budget; or
 * `["dkg-call", "graph-operation", graph, operation IRI, program IRI, source
 * hash, grants digest]`, so sellers with the same approval share one budget,
 * and a change to what runs is another service. No call service has a model's
 * id, which is keccak256 of the model's URN.
 *
 * **What a receipt commits to.** keccak256 of `0xfe`, then the UTF-8 of the
 * RFC 8785 JSON of `[kind, IRI, what runs, inputs, output]`. What runs is a
 * saved query's definition digest, which its IRI fixes, or an operation's
 * service id, which leaves out its name and description: its sellers under
 * other names, and a seller after a rename, commit to an answer alike. The
 * inputs are not in the signed request, so the commitment is what ties an
 * output to the call's own. `0xfe` is never in UTF-8, nor the `0xff` that
 * starts a model's result with tool calls.
 */
import { ethers } from 'ethers';
import {
  buildQueryCatalogWrite,
  canonicalizeJson,
  normalizeQueryCatalogParameters,
  prepareQueryCatalogExecution,
  type CanonicalJsonValue,
  type QueryCatalogParameterDefinition,
} from '@origintrail-official/dkg-core';
import { canonicalProgramInputs } from '@origintrail-official/dkg-core/graph-computer-protocol';
import { PEER_LIMITS, WireError } from './wire.js';

/** The kinds of call a seller sells. */
export const CALL_KINDS = ['catalog-query', 'graph-operation'] as const;
export type CallKind = (typeof CALL_KINDS)[number];

/** The bounds of a call's inputs and output, and of its backend's time. */
export const CALL_LIMITS = Object.freeze({
  /** A saved query's inputs: at most this many, a text one of at most `inputBytes` bytes of UTF-8. */
  inputs: 32,
  inputBytes: 4_096,
  /** An operation's inputs: a JSON array of at most this many bytes as RFC 8785 JSON, nested at most this deep. */
  operationInputBytes: 65_536,
  operationInputDepth: 20,
  /** A call's output: at most this many rows (an operation's: outputs) and bytes, by default and at most; a seller may state fewer. */
  maxRows: 1_000,
  maxResultBytes: 1024 * 1024,
  /** How long its backend may take, by default. */
  timeoutMs: 30_000,
  /**
   * An operation's call, by default: a program approved with the Graph Computer's default limit (30 s), and the
   * margin a call keeps beyond it (`operationTimeMarginMs`).
   */
  operationTimeoutMs: 40_000,
  /** And at most: a call service's longest time, `MAX_CALL_TIMEOUT_MS` (seller-call.ts), 20 s inside a buyer's wait. */
  maxTimeoutMs: PEER_LIMITS.serveTimeoutMs - 20_000,
  /**
   * What a call keeps beyond an operation's own time limit, for the Graph Computer's steps around the run: reading
   * its approval and program, starting it, and writing its record. The operation's own limit always runs out first.
   */
  operationTimeMarginMs: 10_000,
});

/**
 * A saved query, as an offer carries it: every field its IRI is computed from (`buildQueryCatalogWrite`), the graph
 * it runs in, and the view, Verifiable Memory, said or not.
 */
export interface CatalogQueryDefinition {
  kind: 'catalog-query';
  contextGraphId: string;
  queryIri: string;
  subGraph: string;
  catalogSlug: string;
  name: string;
  description?: string;
  sparql: string;
  resultColumn?: string;
  rank: number;
  parameters: QueryCatalogParameterDefinition[];
  view?: 'verifiable-memory';
}

/** A saved query an operation may run, as its approval pins it: the item, its definition's hash, and its rows' shape's. */
export interface OperationQueryGrant {
  selector: string;
  queryIri: string;
  definitionSha256: string;
  outputSchemaSha256: string;
}

/** An operation another one may call, by what it runs: never by its approval's digest, which names who runs it. */
export interface OperationChild {
  operationIri: string;
  programIri: string;
  sourceHash: string;
  grantsDigest: string;
}

/** What an approval lets an operation run: its saved query, the tools its program takes, its limits, and its children. */
export interface OperationGrants {
  query?: OperationQueryGrant;
  tools: string[];
  maxCalls: number;
  maxConcurrency: number;
  timeoutMs: number;
  children: OperationChild[];
}

/**
 * An approved Graph Computer operation, as an offer carries it: the program it runs, by the SHA-256 of its source,
 * what it may run (`grants`, and their digest), and the program's name and description, which say what it takes.
 */
export interface GraphOperationDefinition {
  kind: 'graph-operation';
  contextGraphId: string;
  operationIri: string;
  programIri: string;
  sourceHash: string;
  grants: OperationGrants;
  grantsDigest: string;
  /** The program's name, or the operation's IRI when it has none. */
  name: string;
  description?: string;
}

/** What a call service sells, as its offer carries it. */
export type CallDefinition = CatalogQueryDefinition | GraphOperationDefinition;

/** A saved query's inputs: its values for its parameters, by name. */
export type CatalogQueryInputs = Record<string, string | number | boolean>;
/** An operation's inputs: the JSON values its program is called with. */
export type OperationInputs = CanonicalJsonValue[];
/** A call's inputs, as its kind takes them. */
export type CallInputs = CatalogQueryInputs | OperationInputs;

/** A saved query's output: its rows, each an RDF term by variable, as the store writes them. */
export interface CatalogQueryOutput {
  bindings: Array<Record<string, string>>;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const keccakOfJson = (value: CanonicalJsonValue) => ethers.keccak256(ethers.toUtf8Bytes(canonicalizeJson(value)));

/** The service id of a saved query, by its IRI. */
export function catalogQueryServiceIdOf(queryIri: string): string {
  return ethers.id(JSON.stringify(['dkg-call', 'catalog-query', queryIri]));
}

/** The service id of an operation, by its graph and IRI, its program, and the digest of what it may run. */
export function graphOperationServiceIdOf(
  d: Pick<GraphOperationDefinition, 'contextGraphId' | 'operationIri' | 'programIri' | 'sourceHash' | 'grantsDigest'>,
): string {
  return ethers.id(JSON.stringify(['dkg-call', 'graph-operation', d.contextGraphId, d.operationIri, d.programIri, d.sourceHash, d.grantsDigest]));
}

/** The service id of what a definition sells. */
export function callServiceIdOf(definition: CallDefinition): string {
  return definition.kind === 'graph-operation' ? graphOperationServiceIdOf(definition) : catalogQueryServiceIdOf(definition.queryIri);
}

/** The IRI a definition names: what it sells. */
export function callTargetOf(definition: CallDefinition): string {
  return definition.kind === 'graph-operation' ? definition.operationIri : definition.queryIri;
}

/** Grants as plain JSON: their fields that are set, as a definition and their digest carry them. */
function grantsJson(g: OperationGrants): Record<string, CanonicalJsonValue> {
  return {
    ...(g.query ? { query: { ...g.query } } : {}), tools: [...g.tools], maxCalls: g.maxCalls, maxConcurrency: g.maxConcurrency, timeoutMs: g.timeoutMs,
    children: g.children.map((c) => ({ operationIri: c.operationIri, programIri: c.programIri, sourceHash: c.sourceHash, grantsDigest: c.grantsDigest })),
  };
}

/** keccak256 of grants' RFC 8785 JSON: what an operation's service id names of them. */
export function grantsDigestOf(grants: OperationGrants): string {
  return keccakOfJson(grantsJson(grants));
}

/** A definition as plain JSON: its fields that are set, as the offer's literal and its digest carry them. */
function definitionJson(d: CallDefinition): Record<string, CanonicalJsonValue> {
  if (d.kind === 'graph-operation') {
    return {
      kind: d.kind, contextGraphId: d.contextGraphId, operationIri: d.operationIri, programIri: d.programIri, sourceHash: d.sourceHash,
      grants: grantsJson(d.grants), grantsDigest: d.grantsDigest, name: d.name, ...(d.description !== undefined ? { description: d.description } : {}),
    };
  }
  return {
    kind: d.kind, contextGraphId: d.contextGraphId, queryIri: d.queryIri, subGraph: d.subGraph, catalogSlug: d.catalogSlug, name: d.name,
    ...(d.description !== undefined ? { description: d.description } : {}), sparql: d.sparql,
    ...(d.resultColumn !== undefined ? { resultColumn: d.resultColumn } : {}), rank: d.rank,
    parameters: d.parameters.map((p) => ({ ...p })) as unknown as CanonicalJsonValue,
    ...(d.view !== undefined ? { view: d.view } : {}),
  };
}

/** A definition as an offer's literal holds it: RFC 8785 JSON. */
export function callDefinitionText(definition: CallDefinition): string {
  return canonicalizeJson(definitionJson(definition));
}

/** keccak256 of a definition's RFC 8785 JSON: what an offer signs of it. */
export function definitionDigestOf(definition: CallDefinition): string {
  return keccakOfJson(definitionJson(definition));
}

const optionalText = (v: unknown, field: string): string | undefined => {
  if (v === undefined) return undefined;
  if (typeof v !== 'string') throw new WireError(`${field} must be text`);
  return v;
};
const text = (v: unknown, field: string): string => {
  if (typeof v !== 'string' || v === '') throw new WireError(`${field} must be text`);
  return v;
};
const matching = (v: unknown, field: string, pattern: RegExp): string => {
  if (typeof v !== 'string' || !pattern.test(v)) throw new WireError(`${field} must be ${pattern === SHA256 ? 'a SHA-256 digest' : 'a keccak256 digest'}`);
  return v;
};
const whole = (v: unknown, field: string): number => {
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 1) throw new WireError(`${field} must be a whole number above 0`);
  return v;
};
const SHA256 = /^[0-9a-f]{64}$/;
const KECCAK = /^0x[0-9a-f]{64}$/;

/** Grants from their JSON, each field checked. Throws `WireError`. */
function grantsFrom(raw: unknown): OperationGrants {
  if (!isRecord(raw) || !Array.isArray(raw.tools) || !Array.isArray(raw.children)) throw new WireError('grants must list their tools and children');
  let query: OperationQueryGrant | undefined;
  if (raw.query !== undefined) {
    const q = raw.query;
    if (!isRecord(q)) throw new WireError('grants.query must be a saved query\'s pin');
    query = {
      selector: text(q.selector, 'grants.query.selector'), queryIri: text(q.queryIri, 'grants.query.queryIri'),
      definitionSha256: matching(q.definitionSha256, 'grants.query.definitionSha256', SHA256),
      outputSchemaSha256: matching(q.outputSchemaSha256, 'grants.query.outputSchemaSha256', SHA256),
    };
  }
  return {
    ...(query ? { query } : {}),
    tools: raw.tools.map((t, i) => text(t, `grants.tools[${i}]`)),
    maxCalls: whole(raw.maxCalls, 'grants.maxCalls'), maxConcurrency: whole(raw.maxConcurrency, 'grants.maxConcurrency'),
    timeoutMs: whole(raw.timeoutMs, 'grants.timeoutMs'),
    children: raw.children.map((c, i) => {
      const at = `grants.children[${i}]`;
      if (!isRecord(c)) throw new WireError(`${at} must be an operation`);
      return {
        operationIri: text(c.operationIri, `${at}.operationIri`), programIri: text(c.programIri, `${at}.programIri`),
        sourceHash: matching(c.sourceHash, `${at}.sourceHash`, SHA256), grantsDigest: matching(c.grantsDigest, `${at}.grantsDigest`, KECCAK),
      };
    }),
  };
}

/** An operation's definition from its JSON, each field checked. Throws `WireError`. */
function graphOperationDefinitionFrom(raw: Record<string, unknown>): GraphOperationDefinition {
  const description = optionalText(raw.description, 'description');
  return {
    kind: 'graph-operation',
    contextGraphId: text(raw.contextGraphId, 'contextGraphId'),
    operationIri: text(raw.operationIri, 'operationIri'),
    programIri: text(raw.programIri, 'programIri'),
    sourceHash: matching(raw.sourceHash, 'sourceHash', SHA256),
    grants: grantsFrom(raw.grants),
    grantsDigest: matching(raw.grantsDigest, 'grantsDigest', KECCAK),
    name: text(raw.name, 'name'),
    ...(description !== undefined ? { description } : {}),
  };
}

/** A definition from its JSON, each field checked; a saved query's parameters as the catalog normalizes them. Throws `WireError`. */
export function callDefinitionFrom(raw: unknown): CallDefinition {
  if (isRecord(raw) && raw.kind === 'graph-operation') return graphOperationDefinitionFrom(raw);
  if (!isRecord(raw) || raw.kind !== 'catalog-query') throw new WireError('a definition must be of a known kind');
  const rank = raw.rank;
  if (typeof rank !== 'number' || !Number.isSafeInteger(rank)) throw new WireError('rank must be a whole number');
  if (raw.view !== undefined && raw.view !== 'verifiable-memory') throw new WireError('view must be verifiable-memory');
  let parameters: QueryCatalogParameterDefinition[];
  try {
    parameters = normalizeQueryCatalogParameters(raw.parameters ?? []);
  } catch (err) {
    throw new WireError(`parameters: ${(err as Error).message}`);
  }
  const description = optionalText(raw.description, 'description');
  const resultColumn = optionalText(raw.resultColumn, 'resultColumn');
  return {
    kind: 'catalog-query',
    contextGraphId: text(raw.contextGraphId, 'contextGraphId'),
    queryIri: text(raw.queryIri, 'queryIri'),
    subGraph: text(raw.subGraph, 'subGraph'),
    catalogSlug: text(raw.catalogSlug, 'catalogSlug'),
    name: text(raw.name, 'name'),
    ...(description !== undefined ? { description } : {}),
    sparql: text(raw.sparql, 'sparql'),
    ...(resultColumn !== undefined ? { resultColumn } : {}),
    rank,
    parameters,
    ...(raw.view !== undefined ? { view: 'verifiable-memory' as const } : {}),
  };
}

/**
 * Whether a definition is one a seller may sell and a buyer may trust. A saved query: its IRI is the one its fields
 * compute to, so it names this exact query, and it runs on Verifiable Memory. An operation: its grants have the digest
 * it names, and its time limit, with the margin a call keeps beyond it, is within the most a call may take.
 */
export function isCanonicalDefinition(definition: CallDefinition): boolean {
  if (definition.kind === 'graph-operation') {
    return grantsDigestOf(definition.grants) === definition.grantsDigest
      && definition.grants.timeoutMs + CALL_LIMITS.operationTimeMarginMs <= CALL_LIMITS.maxTimeoutMs;
  }
  if (definition.view !== undefined && definition.view !== 'verifiable-memory') return false;
  try {
    const { savedQuery } = buildQueryCatalogWrite({
      contextGraphId: definition.contextGraphId, name: definition.name, description: definition.description, sparql: definition.sparql,
      subGraph: definition.subGraph, catalogSlug: definition.catalogSlug, catalogName: '', resultColumn: definition.resultColumn,
      rank: definition.rank, catalogRank: 0, parameters: definition.parameters, view: definition.view,
    });
    return savedQuery.queryIri === definition.queryIri;
  } catch {
    return false;
  }
}

/**
 * A call's inputs, checked against its definition. A saved query's: values for declared parameters only, at most
 * `CALL_LIMITS.inputs`, each a string of at most `CALL_LIMITS.inputBytes` bytes, a finite number, or a boolean, and
 * together a query the definition renders (every required one given, each of its type); a value that is null is not
 * given. An operation's: a JSON array, within the Graph Computer's bounds of its inputs (`CALL_LIMITS`); none given is
 * none. The inputs come back as given, so buyer and seller commit to the same ones. Throws `WireError`.
 */
export function callInputsOf(definition: CallDefinition, raw: unknown): CallInputs {
  if (definition.kind === 'graph-operation') return operationInputsOf(raw);
  if (raw !== undefined && raw !== null && !isRecord(raw)) throw new WireError('inputs must be an object of values by parameter name');
  const entries = Object.entries(raw ?? {}).filter(([, v]) => v !== null && v !== undefined);
  if (entries.length > CALL_LIMITS.inputs) throw new WireError(`a call takes at most ${CALL_LIMITS.inputs} inputs`);
  const declared = new Set(definition.parameters.map((p) => p.name));
  const inputs: CatalogQueryInputs = {};
  for (const [name, value] of entries) {
    if (!declared.has(name)) throw new WireError(`${name} is not a parameter of this query`);
    if (typeof value === 'string') {
      if (ethers.toUtf8Bytes(value).length > CALL_LIMITS.inputBytes) throw new WireError(`${name} must be at most ${CALL_LIMITS.inputBytes} bytes`);
    } else if (typeof value === 'number') {
      if (!Number.isFinite(value)) throw new WireError(`${name} must be a finite number`);
    } else if (typeof value !== 'boolean') {
      throw new WireError(`${name} must be text, a number, or true or false`);
    }
    inputs[name] = value as string | number | boolean;
  }
  try {
    prepareQueryCatalogExecution(definition, inputs);
  } catch (err) {
    throw new WireError((err as Error).message);
  }
  return inputs;
}

/**
 * An operation's inputs: a JSON array the Graph Computer takes (`canonicalProgramInputs`); none is an empty one. What
 * `callInputsOf` checks of an operation's, which needs nothing of its definition. Throws `WireError`.
 */
export function operationInputsOf(raw: unknown): OperationInputs {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new WireError('inputs must be a JSON array of the values the operation is called with');
  try {
    canonicalProgramInputs(raw);
  } catch {
    throw new WireError(`inputs must be JSON of at most ${CALL_LIMITS.operationInputBytes} bytes, nested at most ${CALL_LIMITS.operationInputDepth} deep`);
  }
  return raw as OperationInputs;
}

/** An output over a call's limits, or not of its kind's shape. */
export class CallOutputError extends Error {
  constructor(readonly code: 'ResultTooLarge' | 'Malformed', message: string) {
    super(message);
    this.name = 'CallOutputError';
  }
}

/** The bytes of an output's RFC 8785 JSON, within `maxResultBytes`. Throws `CallOutputError`. */
function checkBytes(output: unknown, maxResultBytes: number): void {
  let bytes: number;
  try {
    bytes = ethers.toUtf8Bytes(canonicalizeJson(output as CanonicalJsonValue)).length;
  } catch {
    throw new CallOutputError('Malformed', 'the output must be JSON');
  }
  if (bytes > maxResultBytes) throw new CallOutputError('ResultTooLarge', `the output is over ${maxResultBytes} bytes`);
}

/**
 * A saved query's output, checked: `{ bindings }` and nothing else, rows of RDF terms as text by variable, at most
 * `maxRows` of them and `maxResultBytes` bytes of RFC 8785 JSON, so the output checked is all of it. Throws
 * `CallOutputError`.
 */
export function catalogQueryOutputOf(raw: unknown, limits: { maxRows: number; maxResultBytes: number }): CatalogQueryOutput {
  if (!isRecord(raw) || !Array.isArray(raw.bindings) || Object.keys(raw).length !== 1) {
    throw new CallOutputError('Malformed', 'the output must be { bindings } and nothing else');
  }
  const rows = raw.bindings;
  if (rows.length > limits.maxRows) throw new CallOutputError('ResultTooLarge', `the output has more than ${limits.maxRows} rows`);
  for (const row of rows) {
    if (!isRecord(row) || !Object.values(row).every((v) => typeof v === 'string')) {
      throw new CallOutputError('Malformed', 'each row must be RDF terms as text, by variable');
    }
  }
  const output = { bindings: rows as Array<Record<string, string>> };
  checkBytes(output, limits.maxResultBytes);
  return output;
}

/**
 * An operation's answer when its program itself failed on the call (the Graph Computer says so): one fixed text, and
 * nothing of how it failed. The program ran, so it is paid, and a repeat gets the same answer.
 */
export const OPERATION_FAILED: Readonly<{ failed: string }> = Object.freeze({ failed: 'the operation failed' });

/** Whether an output is `OPERATION_FAILED`, exactly. */
export function isOperationFailure(raw: unknown): boolean {
  return isRecord(raw) && Object.keys(raw).length === 1 && raw.failed === OPERATION_FAILED.failed;
}

/** An operation's output: its outputs, or the answer that its program failed on the call. */
export type OperationOutput = string[] | typeof OPERATION_FAILED;

/**
 * An operation's output, checked: `OPERATION_FAILED`, or its outputs, as the Graph Computer gives them, each text, at
 * most `maxRows` of them; either within `maxResultBytes` bytes of RFC 8785 JSON, as the offer states it, so a service
 * whose limit is below the fixed answer's bytes answers no failure as paid. Throws `CallOutputError`.
 */
export function operationOutputOf(raw: unknown, limits: { maxRows: number; maxResultBytes: number }): OperationOutput {
  if (isOperationFailure(raw)) {
    checkBytes(OPERATION_FAILED, limits.maxResultBytes);
    return OPERATION_FAILED;
  }
  if (!Array.isArray(raw) || !raw.every((v) => typeof v === 'string')) throw new CallOutputError('Malformed', 'the output must be the operation\'s outputs, as text');
  if (raw.length > limits.maxRows) throw new CallOutputError('ResultTooLarge', `the output has more than ${limits.maxRows} outputs`);
  checkBytes(raw, limits.maxResultBytes);
  return raw as string[];
}

/** A call's output, checked as its kind's (`catalogQueryOutputOf`, `operationOutputOf`). Throws `CallOutputError`. */
export function callOutputOf(definition: CallDefinition, raw: unknown, limits: { maxRows: number; maxResultBytes: number }): unknown {
  return definition.kind === 'graph-operation' ? operationOutputOf(raw, limits) : catalogQueryOutputOf(raw, limits);
}

/** The first byte of a call's committed bytes: never in UTF-8, and not a model's tool-call tag (`0xff`). */
const CALL_RESULT_TAG = 0xfe;

/** What a receipt commits to of what runs (the module comment): a saved query's definition digest, an operation's service id. */
const whatRunsOf = (definition: CallDefinition): string =>
  (definition.kind === 'graph-operation' ? graphOperationServiceIdOf(definition) : definitionDigestOf(definition));

/** What a call's receipt commits to: what runs, its inputs and its output (the module comment). */
export function callCommitmentOf(definition: CallDefinition, inputs: CallInputs, output: unknown): string {
  return callCommitmentFor(definition.kind, callTargetOf(definition), whatRunsOf(definition), inputs, output);
}

/**
 * `callCommitmentOf`, of a call of `kind` to `target` where `whatRuns` ran: for an operation, the service id it was
 * served under, which a repeat may know only from its request once what the operation runs has changed.
 */
export function callCommitmentFor(kind: CallKind, target: string, whatRuns: string, inputs: CallInputs, output: unknown): string {
  const json = canonicalizeJson([kind, target, whatRuns, inputs, output] as CanonicalJsonValue);
  const utf8 = ethers.toUtf8Bytes(json);
  const bytes = new Uint8Array(utf8.length + 1);
  bytes[0] = CALL_RESULT_TAG;
  bytes.set(utf8, 1);
  return ethers.keccak256(bytes);
}

/** keccak256 of a call's inputs as RFC 8785 JSON: what the seller's ledger keeps of them. */
export function inputsDigestOf(inputs: CallInputs): string {
  return keccakOfJson(inputs);
}
