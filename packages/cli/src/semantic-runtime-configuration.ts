import { canonicalizeJson, type CanonicalJsonValue } from '@origintrail-official/dkg-core';
import type { ProgramConfigurationRecord, SemanticProgramBinding, SemanticRuntimeConfig, SemanticRuntimeStore } from '@origintrail-official/dkg-semantic-runtime';

import { programBindingDigest, validateEffectiveProgramBindings, validateProgramBindings, validateEffectiveProgramConfiguration, validateProgramRoutes } from './semantic-runtime-program-bindings.js';
import { programPage, type ProgramPageOptions } from './semantic-runtime-program-page.js';

type Route = NonNullable<SemanticRuntimeConfig['programRoutes']>[number];
type Kind = ProgramConfigurationRecord['kind'];
const key = (graph: string, operation: string) => JSON.stringify([graph, operation]);
type CatalogSnapshot = {
  bindings: SemanticProgramBinding[];
  routes: Route[];
  recordIndex: Map<string, ProgramConfigurationRecord>;
  bindingIndex: Map<string, SemanticProgramBinding>;
  routeIndex: Map<string, Route>;
  bindingPositions: Map<string, number>;
  operationIndex: Map<string, string[]>;
};

// Managed configurations publish authority synchronously after each durable commit.
const configurations = new WeakMap<SemanticRuntimeConfig, SemanticProgramConfiguration>();
/** Persist file defaults, never the runtime's merged durable authority. */
export function programConfigurationForFile<T extends SemanticRuntimeConfig>(config: T): T {
  const managed = configurations.get(config);
  return managed ? { ...config, ...managed.fileDefaults() } : config;
}
export function programBindingFor(config: SemanticRuntimeConfig, graph: string, operation: string, validateUnmanaged = false) {
  const managed = configurations.get(config);
  if (managed) return managed.bindingFor(graph, operation);
  const bindings = config.programBindings ?? [];
  if (!Array.isArray(bindings)) throw new Error('INVALID_PROGRAM_BINDINGS');
  if (validateUnmanaged) validateEffectiveProgramBindings(bindings.filter(binding => binding?.contextGraphId === graph));
  return bindings.find(binding => binding?.contextGraphId === graph && binding.operationIri === operation);
}

/** File entries are defaults. Durable API entries (including revocations) win. */
export class SemanticProgramConfiguration {
  private readonly fileBindings: SemanticProgramBinding[];
  private readonly fileRoutes: Route[];
  private readonly catalog: CatalogSnapshot;

  constructor(private readonly store: SemanticRuntimeStore, private readonly config: SemanticRuntimeConfig) {
    this.fileBindings = config.programBindings ?? [];
    this.fileRoutes = config.programRoutes ?? [];
    validateProgramBindings(this.fileBindings);
    validateProgramRoutes(this.fileRoutes);
    this.catalog = this.merge(store.programConfigurationRecords());
    this.config.programBindings = this.catalog.bindings;
    this.config.programRoutes = this.catalog.routes;
    configurations.set(config, this);
  }

  bindingFor(graph: string, operation: string) {
    return this.catalog.bindingIndex.get(key(graph, operation));
  }

  fileDefaults() {
    return { programBindings: this.fileBindings, programRoutes: this.fileRoutes };
  }

  inspect(kind: Kind, graph: string, operation: string) {
    const record = this.catalog.recordIndex.get(JSON.stringify([kind, graph, operation]));
    const value = kind === 'binding'
      ? this.catalog.bindingIndex.get(key(graph, operation))
      : this.catalog.routeIndex.get(key(graph, operation));
    if (!record && !value) return undefined;
    return {
      contextGraphId: graph, operationIri: operation, origin: record ? 'api' : 'configuration-file',
      revision: record?.revision ?? 0,
      ...(record ? { updatedBy: record.updatedBy, updatedAt: record.updatedAt } : {}),
      ...(kind === 'binding' ? {
        binding: structuredClone(value as SemanticProgramBinding),
        bindingDigest: programBindingDigest(value as SemanticProgramBinding),
      } : { route: value ? structuredClone(value) as Route : null }),
    };
  }

  list(kind: Kind, graph: string) {
    return (this.catalog.operationIndex.get(key(kind, graph)) ?? []).map(operation => this.inspect(kind, graph, operation)!);
  }

  page(graph: string, options: ProgramPageOptions = {}) {
    const page = programPage(graph, this.catalog.operationIndex.get(key('binding', graph)) ?? [],
      operationIri => ({ operationIri, binding: this.catalog.bindingIndex.get(key(graph, operationIri)) }), options);
    return { items: page.items.map(item => this.inspect('binding', graph, item.operationIri)!), nextCursor: page.nextCursor };
  }

  write(kind: Kind, graph: string, operation: string, value: SemanticProgramBinding | Route | null, expectedRevision: number, updatedBy: string) {
    const current = this.inspect(kind, graph, operation);
    if ((current?.revision ?? 0) !== expectedRevision) throw new Error('PROGRAM_CONFIGURATION_CONFLICT');
    const effective = kind === 'binding' && value ? { ...value, authorizationRevision: expectedRevision + 1 } : value;
    const record: ProgramConfigurationRecord = {
      kind, contextGraphId: graph, operationIri: operation, revision: expectedRevision + 1,
      payload: effective === null ? null : canonicalizeJson(effective as unknown as CanonicalJsonValue, { maxBytes: 262_144 }),
      updatedBy, updatedAt: Date.now(),
    };
    // Validate only the changed authority and its overlapping route/binding. The
    // complete configuration was validated at startup; unrelated grants are immutable.
    const selected = record.payload === null ? null : JSON.parse(record.payload);
    if (selected && (selected.contextGraphId !== graph || selected.operationIri !== operation))
      throw new Error('PROGRAM_CONFIGURATION_ID_MISMATCH');
    const id = key(graph, operation);
    if (kind === 'binding') {
      if (!selected) throw new Error('PROGRAM_CONFIGURATION_REVISION_MISMATCH');
      validateProgramBindings([selected]);
      if (this.catalog.routeIndex.has(id)) throw new Error('AMBIGUOUS_PROGRAM_ROUTE');
    } else if (selected) {
      validateProgramRoutes([selected]);
      if (this.catalog.bindingIndex.has(id)) throw new Error('AMBIGUOUS_PROGRAM_ROUTE');
      // Existing route quotas are independent of the unlimited approval catalog.
      const routes = [...this.catalog.routeIndex.values()].filter(route => route.contextGraphId === graph && route.operationIri !== operation);
      validateProgramRoutes([...routes, selected]);
    }
    this.store.writeProgramConfiguration(record, expectedRevision);
    // No await between durable commit and publication of the new authority.
    this.catalog.recordIndex.set(JSON.stringify([kind, graph, operation]), record);
    if (kind === 'binding') {
      const position = this.catalog.bindingPositions.get(id) ?? this.catalog.bindings.length;
      this.catalog.bindings[position] = selected;
      this.catalog.bindingPositions.set(id, position);
      this.catalog.bindingIndex.set(id, selected);
    } else {
      if (selected) this.catalog.routeIndex.set(id, selected);
      else this.catalog.routeIndex.delete(id);
      this.catalog.routes = [...this.catalog.routeIndex.values()];
      this.config.programRoutes = this.catalog.routes;
    }
    const operations = this.catalog.operationIndex.get(key(kind, graph)) ?? [];
    let lo = 0, hi = operations.length;
    while (lo < hi) { const mid = (lo + hi) >>> 1; if (operations[mid] < operation) lo = mid + 1; else hi = mid; }
    if (operations[lo] !== operation) operations.splice(lo, 0, operation);
    this.catalog.operationIndex.set(key(kind, graph), operations);
    return this.inspect(kind, graph, operation)!;
  }

  private merge(records: ProgramConfigurationRecord[]): CatalogSnapshot {
    const bindings = new Map(this.fileBindings.map((entry) => [key(entry.contextGraphId, entry.operationIri), entry]));
    const routes = new Map(this.fileRoutes.map((entry) => [key(entry.contextGraphId, entry.operationIri), entry]));
    for (const record of records) {
      const id = key(record.contextGraphId, record.operationIri);
      const value = record.payload === null ? null : JSON.parse(record.payload);
      if (value && (value.contextGraphId !== record.contextGraphId || value.operationIri !== record.operationIri)) throw new Error('PROGRAM_CONFIGURATION_ID_MISMATCH');
      if (record.kind === 'binding') {
        if (!value || value.authorizationRevision !== record.revision) throw new Error('PROGRAM_CONFIGURATION_REVISION_MISMATCH');
        validateProgramBindings([value]); bindings.set(id, value);
      } else if (value) { validateProgramRoutes([value]); routes.set(id, value); }
      else routes.delete(id);
    }
    const result = { bindings: [...bindings.values()], routes: [...routes.values()] };
    validateEffectiveProgramConfiguration(result.bindings, result.routes);
    const operations = new Map<string, Set<string>>();
    const add = (kind: Kind, graph: string, operation: string) => {
      const id = key(kind, graph);
      if (!operations.has(id)) operations.set(id, new Set());
      operations.get(id)!.add(operation);
    };
    for (const binding of bindings.values()) add('binding', binding.contextGraphId, binding.operationIri);
    for (const route of routes.values()) add('route', route.contextGraphId, route.operationIri);
    for (const record of records) add(record.kind, record.contextGraphId, record.operationIri);
    return {
      ...result, bindingIndex: bindings, routeIndex: routes,
      bindingPositions: new Map(result.bindings.map((binding, index) => [key(binding.contextGraphId, binding.operationIri), index])),
      recordIndex: new Map(records.map(record => [JSON.stringify([record.kind, record.contextGraphId, record.operationIri]), record])),
      operationIndex: new Map([...operations].map(([id, keys]) => [id, [...keys].sort()])),
    };
  }
}
