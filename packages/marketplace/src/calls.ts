// SPDX-License-Identifier: Apache-2.0

/**
 * Call services (OT-RFC-27): a seller's pinned piece of work, with typed
 * inputs and a JSON output, sold at one price per call. Its budgets are of the
 * query class; its unit is `call`, and a served call is one unit.
 *
 * **What is sold.** A kind of call names what runs. The one kind now is a
 * saved query from a context graph's query catalog (`catalog-query`): its
 * SPARQL runs on the graph's Verifiable Memory, with the buyer's values for
 * its typed parameters. No SPARQL crosses the wire, only those values. The
 * query's IRI is computed from every field of its definition, so one IRI is
 * one exact query: an offer carries the definition, and a buyer drops one
 * that does not compute to the IRI it names.
 *
 * **Its service id** is keccak256 of the JSON `["dkg-call", kind, IRI]`:
 * every seller of one saved query serves one budget, and no call service has
 * a model's id, which is keccak256 of the model's URN.
 *
 * **What a receipt commits to.** keccak256 of `0xfe`, then the UTF-8 of the
 * RFC 8785 JSON of `[kind, IRI, definition digest, inputs, output]`. The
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
import { WireError } from './wire.js';

/** The kinds of call a seller sells. */
export const CALL_KINDS = ['catalog-query'] as const;
export type CallKind = (typeof CALL_KINDS)[number];

/** The bounds of a call's inputs and output, and of its backend's time. */
export const CALL_LIMITS = Object.freeze({
  /** A call's inputs: at most this many, a text one of at most `inputBytes` bytes of UTF-8. */
  inputs: 32,
  inputBytes: 4_096,
  /** A call's output: at most this many rows and bytes, by default and at most; a seller may state fewer. */
  maxRows: 1_000,
  maxResultBytes: 1024 * 1024,
  /** How long its backend may take, by default. */
  timeoutMs: 30_000,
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

/** What a call service sells, as its offer carries it. */
export type CallDefinition = CatalogQueryDefinition;

/** A call's inputs: a saved query's values for its parameters, by name. */
export type CallInputs = Record<string, string | number | boolean>;

/** A saved query's output: its rows, each an RDF term by variable, as the store writes them. */
export interface CatalogQueryOutput {
  bindings: Array<Record<string, string>>;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** The service id of a saved query, by its IRI. */
export function catalogQueryServiceIdOf(queryIri: string): string {
  return ethers.id(JSON.stringify(['dkg-call', 'catalog-query', queryIri]));
}

/** The service id of what a definition sells. */
export function callServiceIdOf(definition: CallDefinition): string {
  return catalogQueryServiceIdOf(definition.queryIri);
}

/** The IRI a definition names: what it sells. */
export function callTargetOf(definition: CallDefinition): string {
  return definition.queryIri;
}

/** A definition as plain JSON: its fields that are set, as the offer's literal and its digest carry them. */
function definitionJson(d: CallDefinition): Record<string, CanonicalJsonValue> {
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
  return ethers.keccak256(ethers.toUtf8Bytes(callDefinitionText(definition)));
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

/** A definition from its JSON, each field checked; its parameters as the catalog normalizes them. Throws `WireError`. */
export function callDefinitionFrom(raw: unknown): CallDefinition {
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
 * Whether a definition is one a seller may sell and a buyer may trust: its IRI is the one its fields compute to, so
 * it names this exact query, and it runs on Verifiable Memory.
 */
export function isCanonicalDefinition(definition: CallDefinition): boolean {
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
 * A call's inputs, checked against its definition: values for declared parameters only, at most `CALL_LIMITS.inputs`,
 * each a string of at most `CALL_LIMITS.inputBytes` bytes, a finite number, or a boolean, and together a query the
 * definition renders (every required one given, each of its type). A value that is null is not given. The inputs
 * come back as given, so buyer and seller commit to the same ones. Throws `WireError`.
 */
export function callInputsOf(definition: CallDefinition, raw: unknown): CallInputs {
  if (raw !== undefined && raw !== null && !isRecord(raw)) throw new WireError('inputs must be an object of values by parameter name');
  const entries = Object.entries(raw ?? {}).filter(([, v]) => v !== null && v !== undefined);
  if (entries.length > CALL_LIMITS.inputs) throw new WireError(`a call takes at most ${CALL_LIMITS.inputs} inputs`);
  const declared = new Set(definition.parameters.map((p) => p.name));
  const inputs: CallInputs = {};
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

/** An output over a call's limits, or not of its kind's shape. */
export class CallOutputError extends Error {
  constructor(readonly code: 'ResultTooLarge' | 'Malformed', message: string) {
    super(message);
    this.name = 'CallOutputError';
  }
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
  let bytes: number;
  try {
    bytes = ethers.toUtf8Bytes(canonicalizeJson(output as unknown as CanonicalJsonValue)).length;
  } catch {
    throw new CallOutputError('Malformed', 'the output must be JSON');
  }
  if (bytes > limits.maxResultBytes) throw new CallOutputError('ResultTooLarge', `the output is over ${limits.maxResultBytes} bytes`);
  return output;
}

/** The first byte of a call's committed bytes: never in UTF-8, and not a model's tool-call tag (`0xff`). */
const CALL_RESULT_TAG = 0xfe;

/** What a call's receipt commits to: its definition, its inputs and its output (the module comment). */
export function callCommitmentOf(definition: CallDefinition, inputs: CallInputs, output: unknown): string {
  const json = canonicalizeJson([definition.kind, callTargetOf(definition), definitionDigestOf(definition), inputs, output] as CanonicalJsonValue);
  const utf8 = ethers.toUtf8Bytes(json);
  const bytes = new Uint8Array(utf8.length + 1);
  bytes[0] = CALL_RESULT_TAG;
  bytes.set(utf8, 1);
  return ethers.keccak256(bytes);
}

/** keccak256 of a call's inputs as RFC 8785 JSON: what the seller's ledger keeps of them. */
export function inputsDigestOf(inputs: CallInputs): string {
  return ethers.keccak256(ethers.toUtf8Bytes(canonicalizeJson(inputs)));
}
