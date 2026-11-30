// SPDX-License-Identifier: Apache-2.0
/**
 * Shared by the call services' tests: a saved query's definition, built by the
 * query catalog's own write, so its IRI is the one its fields compute to; and
 * a backend whose definition and output a test sets.
 */
import { buildQueryCatalogWrite } from '@origintrail-official/dkg-core';
import { CallRefused, type CallBackend, type CallDefinition, type CallInputs, type CallRunLimits } from '../../src/index.js';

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
  runs: Array<{ definition: CallDefinition; inputs: CallInputs; limits: CallRunLimits }> = [];
  describes = 0;

  constructor(definition: CallDefinition | null = definitionOf()) {
    this.definition = definition;
  }

  async describe(): Promise<CallDefinition | null> {
    this.describes++;
    if (this.definition instanceof Error) throw this.definition;
    return this.definition;
  }

  async run(definition: CallDefinition, inputs: CallInputs, limits: CallRunLimits): Promise<unknown> {
    this.runs.push({ definition, inputs, limits });
    if (this.delayMs > 0) await new Promise((resolve) => setTimeout(resolve, this.delayMs));
    if (this.next instanceof Error) throw this.next;
    return this.next;
  }
}

export const refused = (code: 'BadRequest' | 'ResultTooLarge', message = 'refused as asked') => new CallRefused(code, message);
