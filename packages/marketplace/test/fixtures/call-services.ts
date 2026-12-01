// SPDX-License-Identifier: Apache-2.0
/**
 * Shared by the call services' tests: a saved query's definition, built by the
 * query catalog's own write, so its IRI is the one its fields compute to; an
 * approved operation's, its grants with their digest; and backends whose
 * definition and output a test sets, one of which keeps each call's answer by
 * its request digest, as the Graph Computer's execution records do.
 */
import { buildQueryCatalogWrite } from '@origintrail-official/dkg-core';
import {
  CallAnswerGone,
  CallRefused,
  grantsDigestOf,
  type CallBackend,
  type CallDefinition,
  type CallInputs,
  type CallRun,
  type CallRunLimits,
  type GraphOperationDefinition,
  type OperationGrants,
} from '../../src/index.js';

export const SOLD_GRAPH = 'cg-sold';

/** A saved query of `SOLD_GRAPH`'s catalog: a line's devices and their temperature, its limit 10 unless given. */
export function definitionOf(over: { name?: string; sparql?: string; view?: 'verifiable-memory' | 'working-memory' } = {}): CallDefinition {
  const input = {
    contextGraphId: SOLD_GRAPH,
    name: over.name ?? 'Devices on a line',
    description: 'Devices on one line, with their temperature',
    sparql: over.sparql ?? 'SELECT ?device ?t WHERE { ?device <urn:example:line> {{line}} . ?device <urn:example:temperatureC> ?t . } LIMIT {{limit}}',
    subGraph: '__context_graph',
    catalogSlug: 'devices',
    catalogName: 'Devices',
    rank: 1,
    catalogRank: 0,
    parameters: [{ name: 'line', type: 'iri' }, { name: 'limit', type: 'integer', defaultValue: 10 }],
    view: (over.view ?? 'verifiable-memory') as 'verifiable-memory',
  };
  const { savedQuery } = buildQueryCatalogWrite(input);
  return {
    kind: 'catalog-query', contextGraphId: SOLD_GRAPH, queryIri: savedQuery.queryIri, subGraph: savedQuery.subGraph, catalogSlug: savedQuery.catalogSlug,
    name: savedQuery.name, description: input.description, sparql: savedQuery.sparql, rank: savedQuery.rank, parameters: savedQuery.parameters,
    view: input.view,
  };
}

export const INPUTS: CallInputs = { line: 'urn:example:line:A' };
export const OUTPUT = { bindings: [{ device: 'urn:example:device:001', t: '"21.5"' }, { device: 'urn:example:device:002', t: '"19"' }] };

/** A backend a test steers: the definition it reads, and each run's output, refusal or failure, and how long it takes; each run kept with the definition it ran. */
export class FakeCallBackend implements CallBackend {
  definition: CallDefinition | null | Error;
  next: unknown | Error = OUTPUT;
  delayMs = 0;
  runs: Array<{ definition: CallDefinition; inputs: CallInputs; limits: CallRunLimits; call: CallRun }> = [];
  describes = 0;

  constructor(definition: CallDefinition | null = definitionOf()) {
    this.definition = definition;
  }

  async describe(): Promise<CallDefinition | null> {
    this.describes++;
    if (this.definition instanceof Error) throw this.definition;
    return this.definition;
  }

  async run(definition: CallDefinition, inputs: CallInputs, limits: CallRunLimits, call: CallRun): Promise<unknown> {
    this.runs.push({ definition, inputs, limits, call });
    if (this.delayMs > 0) await new Promise((resolve) => setTimeout(resolve, this.delayMs));
    if (this.next instanceof Error) throw this.next;
    return this.next;
  }
}

/** An approved operation of `SOLD_GRAPH`: it may run the saved query of `definitionOf`, and its grants have their digest. */
export function operationOf(over: { grants?: Partial<OperationGrants>; sourceHash?: string; operationIri?: string } = {}): GraphOperationDefinition {
  const grants: OperationGrants = {
    query: { selector: 'devices', queryIri: definitionOf().queryIri, definitionSha256: 'a1'.repeat(32), outputSchemaSha256: 'b2'.repeat(32) },
    tools: ['urn:example:tool:query'], maxCalls: 8, maxConcurrency: 2, timeoutMs: 20_000, children: [],
    ...over.grants,
  };
  return {
    kind: 'graph-operation', contextGraphId: SOLD_GRAPH, operationIri: over.operationIri ?? 'urn:example:operation:hottest',
    programIri: 'urn:example:program:hottest:1', sourceHash: over.sourceHash ?? 'c3'.repeat(32), grants, grantsDigest: grantsDigestOf(grants),
    name: 'Hottest device', description: 'Called with a line\'s IRI; gives its hottest device',
  };
}

export const OPERATION_INPUTS = ['urn:example:line:A', { atMost: 3 }];
export const OPERATION_OUTPUT = ['{"device":"urn:example:device:001","temperatureC":21.5}'];

/**
 * An operation's backend a test steers: it keeps each call's answer by its request digest, as an execution record, and
 * answers a call it has an answer for from there without running it again; a repeat it has none for is gone.
 */
export class FakeOperationBackend extends FakeCallBackend {
  readonly records = new Map<string, unknown>();
  executions = 0;

  constructor(definition: CallDefinition | null = operationOf()) {
    super(definition);
    this.next = OPERATION_OUTPUT;
  }

  override async run(definition: CallDefinition, inputs: CallInputs, limits: CallRunLimits, call: CallRun): Promise<unknown> {
    if (this.records.has(call.requestDigest)) {
      this.runs.push({ definition, inputs, limits, call });
      return this.records.get(call.requestDigest);
    }
    if (call.repeat) {
      this.runs.push({ definition, inputs, limits, call });
      throw new CallAnswerGone('no execution record');
    }
    const output = await super.run(definition, inputs, limits, call);
    this.executions++;
    this.records.set(call.requestDigest, output);
    return output;
  }

  /** Calls recalled from their records, by request digest. */
  readonly recalls: string[] = [];

  async recall(call: CallRun): Promise<unknown> {
    this.recalls.push(call.requestDigest);
    if (!this.records.has(call.requestDigest)) throw new CallAnswerGone('no execution record');
    return this.records.get(call.requestDigest);
  }
}

export const refused = (code: 'BadRequest' | 'ResultTooLarge', message = 'refused as asked') => new CallRefused(code, message);
