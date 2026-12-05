import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { SemanticProgramBinding, SemanticRuntimeConfig } from '@origintrail-official/dkg-semantic-runtime';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { SemanticRuntimeStore } from '../../semantic-runtime/src/persistence.js';
import { SemanticProgramConfiguration } from '../src/semantic-runtime-configuration.js';
import {
  programBindingDigest, validateEffectiveProgramConfiguration, validateProgramBindings,
  validateProgramConfiguration, validateProgramRoutes,
} from '../src/semantic-runtime-program-bindings.js';
import { invokeBoundSemanticProgram, startConfiguredSemanticRuntime, validateSemanticRuntimeConfig } from '../src/semantic-runtime.js';

import { DkgHomeFiles, DEFAULT_CONFIG } from '../src/config.js';

const owner = '0x1111111111111111111111111111111111111111';
const stores: SemanticRuntimeStore[] = [];
const dirs: string[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function open(file = ':memory:') {
  const store = new SemanticRuntimeStore(file); stores.push(store); return store;
}
function binding(index: number, graph = 'tenant-one'): SemanticProgramBinding {
  return {
    contextGraphId: graph, operationIri: `urn:example:operation:${index}`, enabled: true,
    allowedCallerAgentAddresses: [owner], executorAgentAddress: owner, executionLayer: 'wm',
    program: { contextGraphId: graph + '-programs', programIri: `urn:example:program:${index}`,
      programLayer: 'wm', authorAgentAddress: owner, sourceHash: 'ab'.repeat(32) },
    assetCreation: { toolIri: 'urn:example:tool:create' },
  };
}
const bindings = (count: number, graph: string) => Array.from({ length: count }, (_, i) => binding(i, graph));
const route = (index: number, graph = 'tenant-one') => ({ contextGraphId: graph, operationIri: `urn:example:route:${index}`, targetPeerId: 'peer-one' });

describe('graph-scoped durable Program configuration', () => {
  it('restores and pages 131072 durable approvals in one graph without a quota', () => {
    const dir = mkdtempSync(join(tmpdir(), 'program-capacity-')); dirs.push(dir);
    const file = join(dir, 'runtime.sqlite'); let store = open(file);
    // Batch the durable-store fixture, not the production approval API: this
    // proves storage/restart/catalog capacity, not 131072 source uploads/invocations.
    const started = performance.now();
    (store as any).db.transaction(() => {
      for (let i = 0; i < 131_072; i++) {
        const item = { ...binding(i), authorizationRevision: 1 };
        store.writeProgramConfiguration({ kind: 'binding', contextGraphId: item.contextGraphId,
          operationIri: item.operationIri, payload: JSON.stringify(item), updatedBy: owner, updatedAt: 1 }, 0);
      }
    })();
    store.close(); store = open(file);
    const config: SemanticRuntimeConfig = {};
    const manager = new SemanticProgramConfiguration(store as any, config);
    expect(config.programBindings).toHaveLength(131_072);
    const keys = new Set<string>(); let cursor: string | undefined;
    do {
      const page = manager.page('tenant-one', { limit: 256, cursor });
      for (const entry of page.items) { expect(keys.has(entry.operationIri)).toBe(false); keys.add(entry.operationIri); }
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    expect(keys.size).toBe(131_072);
    expect(manager.page('another-tenant').items).toEqual([]);
    const extra = binding(131_072);
    expect(manager.write('binding', extra.contextGraphId, extra.operationIri, extra, 0, owner).revision).toBe(1);
    expect(store.programConfigurationRecords()).toHaveLength(131_073);
    console.info(JSON.stringify({ programCatalogCapacity: 131_072, persistedAfterExtra: 131_073,
      restoreAndFullTraversalMs: Math.round(performance.now() - started), rssBytes: process.memoryUsage().rss }));
  }, 120_000);

  it('saves file defaults and restarts with 257 durable approvals after an unrelated config change', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'program-config-save-')); dirs.push(dir);
    const files = new DkgHomeFiles(dir);
    const original = binding(0);
    const config = { ...DEFAULT_CONFIG, semanticRuntime: { enabled: true, programBindings: [original], programRoutes: [route(0)] } };
    let runtime = (await startConfiguredSemanticRuntime(config.semanticRuntime, { dataDirectory: dir, log: () => {} }))!;
    try {
      for (let i = 0; i < 257; i++) {
        const item = binding(i);
        runtime.configuration.write('binding', item.contextGraphId, item.operationIri, item, 0, owner);
      }
      runtime.configuration.write('binding', original.contextGraphId, original.operationIri, { ...original, enabled: false }, 1, owner);
      runtime.configuration.write('route', original.contextGraphId, route(0).operationIri, null, 0, owner);
      config.name = 'unrelated-name-change';
      await files.saveConfig(config);
      const saved = await files.loadConfig();
      expect(saved.name).toBe('unrelated-name-change');
      expect(saved.semanticRuntime?.programBindings).toEqual([original]);
      expect(saved.semanticRuntime?.programRoutes).toEqual([route(0)]);
      expect(config.semanticRuntime.programBindings).toHaveLength(257);
      expect(config.semanticRuntime.programBindings[0].enabled).toBe(false);
      await runtime.stop();
      runtime = (await startConfiguredSemanticRuntime(saved.semanticRuntime, { dataDirectory: dir, log: () => {} }))!;
      expect(runtime.configuration.list('binding', original.contextGraphId)).toHaveLength(257);
      expect(runtime.configuration.bindingFor(original.contextGraphId, original.operationIri)?.enabled).toBe(false);
      expect(runtime.configuration.inspect('route', original.contextGraphId, route(0).operationIri)?.route).toBeNull();
      expect(runtime.configuration.page(original.contextGraphId).items).toHaveLength(50);
    } finally { await runtime.stop(); }
  });

  it('retains the 256-entry trusted file input limits', () => {
    expect(() => validateProgramBindings(bindings(257, 'tenant-one'))).toThrow('INVALID_PROGRAM_BINDINGS');
    const acrossGraphs = [...bindings(256, 'tenant-one'), binding(0, 'tenant-two')];
    expect(() => validateProgramBindings(acrossGraphs)).toThrow('INVALID_PROGRAM_BINDINGS');
    expect(() => validateProgramRoutes(Array.from({ length: 257 }, (_, i) => route(i, 'tenant-' + i)))).toThrow('INVALID_PROGRAM_ROUTES');
    expect(() => new SemanticProgramConfiguration(open(), { programBindings: acrossGraphs })).toThrow('INVALID_PROGRAM_BINDINGS');
  });

  it('allows more than 256 durable approvals in one graph', () => {
    const effective = [...bindings(256, 'tenant-one'), ...bindings(256, 'tenant-two')];
    expect(() => validateEffectiveProgramConfiguration(effective, [])).not.toThrow();
    expect(() => validateSemanticRuntimeConfig({ programBindings: effective })).not.toThrow();
    expect(() => validateEffectiveProgramConfiguration([...effective, binding(256)], [])).not.toThrow();
    expect(() => validateProgramConfiguration(effective, [])).toThrow('INVALID_PROGRAM_BINDINGS');
  });

  it('validates every effective grant, including malformed entries and duplicate operations', () => {
    const effective = [...bindings(256, 'tenant-one'), binding(0, 'tenant-two')];
    expect(() => validateEffectiveProgramConfiguration([...effective, { ...binding(1, 'tenant-two'), executorAgentAddress: 'invalid' }], [])).toThrow('INVALID_PROGRAM_BINDING');
    expect(() => validateEffectiveProgramConfiguration([...effective, binding(0, 'tenant-two')], [])).toThrow('DUPLICATE_PROGRAM_BINDING');
    expect(() => validateEffectiveProgramConfiguration([...effective, { ...binding(1, 'tenant-two'), contextGraphId: 'bad graph' }], [])).toThrow('INVALID_PROGRAM_BINDING_GRAPH');
    expect(() => validateEffectiveProgramConfiguration(null, [])).toThrow('INVALID_PROGRAM_BINDINGS');
  });

  it('keeps graph-local route limits, duplicate detection and binding/route ambiguity', () => {
    const routes = [...Array.from({ length: 256 }, (_, i) => route(i)), ...Array.from({ length: 256 }, (_, i) => route(i, 'tenant-two'))];
    expect(() => validateEffectiveProgramConfiguration([], routes)).not.toThrow();
    expect(() => validateEffectiveProgramConfiguration([], [...routes, route(256)])).toThrow('INVALID_PROGRAM_ROUTES');
    expect(() => validateEffectiveProgramConfiguration([], [...routes.slice(0, -1), route(0, 'tenant-two')])).toThrow('DUPLICATE_PROGRAM_ROUTE');
    expect(() => validateEffectiveProgramConfiguration([], [...routes, { ...route(256, 'tenant-two'), targetPeerId: '' }])).toThrow('INVALID_PROGRAM_ROUTE');
    expect(() => validateEffectiveProgramConfiguration(bindings(1, 'tenant-two'), [{ ...route(0, 'tenant-two'), operationIri: binding(0).operationIri }])).toThrow('AMBIGUOUS_PROGRAM_ROUTE');
  });

  it('persists more than 256 total grants, restarts, and preserves exact pins and owner ACLs', () => {
    const dir = mkdtempSync(join(tmpdir(), 'graph-config-quota-')); dirs.push(dir);
    const file = join(dir, 'runtime.sqlite'); let store = open(file);
    let config: SemanticRuntimeConfig = {};
    const manager = new SemanticProgramConfiguration(store as any, config);
    for (const item of bindings(256, 'tenant-one')) manager.write('binding', item.contextGraphId, item.operationIri, item, 0, owner);
    const extra = binding(0, 'tenant-two');
    const before = manager.write('binding', extra.contextGraphId, extra.operationIri, extra, 0, owner);
    expect(store.programConfigurationRecords()).toHaveLength(257);
    expect(config.programBindings).toHaveLength(257);
    store.close(); store = open(file); config = {};
    const restarted = new SemanticProgramConfiguration(store as any, config);
    expect(config.programBindings).toHaveLength(257);
    expect(restarted.inspect('binding', extra.contextGraphId, extra.operationIri)).toEqual(before);
    expect(before.binding!.allowedCallerAgentAddresses).toEqual([owner]);
    expect(before.bindingDigest).toBe(programBindingDigest(before.binding!));
  });

  it('retains revocation CAS slots while accepting approvals beyond 256', () => {
    const store = open(); const config: SemanticRuntimeConfig = {};
    const manager = new SemanticProgramConfiguration(store as any, config);
    for (const item of bindings(256, 'tenant-one')) manager.write('binding', item.contextGraphId, item.operationIri, item, 0, owner);
    const first = binding(0);
    const revoked = manager.write('binding', first.contextGraphId, first.operationIri, { ...first, enabled: false }, 1, owner);
    expect(revoked.revision).toBe(2); expect(revoked.binding!.enabled).toBe(false);
    expect(() => manager.write('binding', first.contextGraphId, first.operationIri, first, 1, owner)).toThrow('PROGRAM_CONFIGURATION_CONFLICT');
    const overflow = binding(256);
    expect(() => manager.write('binding', overflow.contextGraphId, overflow.operationIri, overflow, 0, owner)).not.toThrow();
    expect(store.programConfigurationRecords()).toHaveLength(257);
    expect(manager.inspect('binding', overflow.contextGraphId, overflow.operationIri)?.binding?.enabled).toBe(true);
    const another = binding(0, 'tenant-two');
    expect(() => manager.write('binding', another.contextGraphId, another.operationIri, another, 0, owner)).not.toThrow();
  });

  it('keeps durable route tombstones at the cap and uses independent graph/kind quotas', () => {
    const store = open();
    const write = (item: ReturnType<typeof route>, revision = 0, payload: string | null = JSON.stringify(item)) => store.writeProgramConfiguration({
      kind: 'route', contextGraphId: item.contextGraphId, operationIri: item.operationIri, payload, updatedBy: owner, updatedAt: 1,
    }, revision);
    for (let i = 0; i < 256; i++) write(route(i));
    expect(write(route(0), 1, null)).toBe(2);
    expect(() => write(route(256))).toThrow('PROGRAM_CONFIGURATION_LIMIT');
    expect(() => write(route(0, 'tenant-two'))).not.toThrow();
    expect(() => write(route(0), 1)).toThrow('PROGRAM_CONFIGURATION_CONFLICT');
    const grant = { ...binding(0), authorizationRevision: 1 };
    expect(() => store.writeProgramConfiguration({ kind: 'binding', contextGraphId: grant.contextGraphId,
      operationIri: grant.operationIri, payload: JSON.stringify(grant), updatedBy: owner, updatedAt: 1 }, 0)).not.toThrow();
    const config: SemanticRuntimeConfig = {};
    const manager = new SemanticProgramConfiguration(store as any, config);
    expect(config.programRoutes).toHaveLength(256);
    expect(manager.inspect('route', 'tenant-one', route(0).operationIri)!.route).toBeNull();
  });

  it('validates durable schema/revisions and rejects ambiguous route updates before persistence', () => {
    const store = open(); const manager = new SemanticProgramConfiguration(store as any, {});
    const first = binding(0); manager.write('binding', first.contextGraphId, first.operationIri, first, 0, owner);
    expect(() => manager.write('route', first.contextGraphId, first.operationIri,
      { ...route(0), operationIri: first.operationIri }, 0, owner)).toThrow('AMBIGUOUS_PROGRAM_ROUTE');
    expect(store.programConfigurationRecords()).toHaveLength(1);
    expect(() => manager.write('binding', 'tenant-two', 'urn:example:operation:1', { ...binding(1, 'tenant-two'), enabled: 'yes' } as any, 0, owner)).toThrow('INVALID_PROGRAM_BINDING');
    expect(store.programConfigurationRecords()).toHaveLength(1);
    const invalid = { ...binding(1, 'tenant-two'), authorizationRevision: 2 };
    store.writeProgramConfiguration({ kind: 'binding', contextGraphId: invalid.contextGraphId, operationIri: invalid.operationIri,
      payload: JSON.stringify(invalid), updatedBy: owner, updatedAt: 1 }, 0);
    expect(() => new SemanticProgramConfiguration(store as any, {})).toThrow('PROGRAM_CONFIGURATION_REVISION_MISMATCH');
  });

  it('publishes only committed detached updates and preserves file defaults and route conflicts', () => {
    const store = open(), original = binding(0);
    const config: SemanticRuntimeConfig = { programBindings: [original], programRoutes: [route(0)] };
    const manager = new SemanticProgramConfiguration(store, config);
    const update = { ...original, enabled: false };
    manager.write('binding', original.contextGraphId, original.operationIri, update, 0, owner);
    update.enabled = true;
    expect(manager.bindingFor(original.contextGraphId, original.operationIri)?.enabled).toBe(false);
    const fail = vi.spyOn(store, 'writeProgramConfiguration').mockImplementationOnce(() => { throw Error('disk unavailable'); });
    expect(() => manager.write('binding', original.contextGraphId, original.operationIri, original, 1, owner)).toThrow('disk unavailable');
    expect(manager.inspect('binding', original.contextGraphId, original.operationIri)?.revision).toBe(1);
    expect(manager.bindingFor(original.contextGraphId, original.operationIri)?.enabled).toBe(false);
    fail.mockRestore();
    expect(() => manager.write('binding', original.contextGraphId, original.operationIri,
      { ...original, operationIri: 'urn:wrong' }, 1, owner)).toThrow('PROGRAM_CONFIGURATION_ID_MISMATCH');
    expect(() => manager.write('binding', original.contextGraphId, route(0).operationIri,
      { ...original, operationIri: route(0).operationIri }, 0, owner)).toThrow('AMBIGUOUS_PROGRAM_ROUTE');
    manager.write('route', original.contextGraphId, route(0).operationIri, null, 0, owner);
    expect(config.programRoutes).toEqual([]);
    manager.write('binding', original.contextGraphId, route(0).operationIri,
      { ...original, operationIri: route(0).operationIri }, 0, owner);
    expect(manager.inspect('binding', original.contextGraphId, route(0).operationIri)?.revision).toBe(1);
    const restored = new SemanticProgramConfiguration(store, { programBindings: [original], programRoutes: [route(0)] });
    for (const kind of ['binding', 'route'] as const) {
      expect(restored.list(kind, original.contextGraphId)).toEqual(manager.list(kind, original.contextGraphId));
      for (const item of manager.list(kind, original.contextGraphId))
        expect(manager.inspect(kind, original.contextGraphId, item.operationIri)).toEqual(item);
    }
    expect(restored.page(original.contextGraphId)).toEqual(manager.page(original.contextGraphId));
    expect(manager.page(original.contextGraphId).items.map(item => item.operationIri)).toEqual([route(0).operationIri]);
  });

  it('checks invocation authority in its own bounded graph after independent approvals exceed 256', async () => {
    const effective = [...bindings(256, 'tenant-one'), binding(0, 'tenant-two')];
    const query = vi.fn(); const agent = { query };
    await expect(invokeBoundSemanticProgram(agent as any, {} as any, 'tenant-two', binding(0).operationIri,
      '123e4567-e89b-42d3-a456-426614174099', { programBindings: effective }, undefined)).rejects.toMatchObject({ code: 'PROGRAM_INVOCATION_FORBIDDEN' });
    expect(query).not.toHaveBeenCalled();
    await expect(invokeBoundSemanticProgram(agent as any, {} as any, 'tenant-one', binding(0).operationIri,
      '123e4567-e89b-42d3-a456-426614174099', { programBindings: [...effective, binding(256)] }, undefined)).rejects.toMatchObject({ code: 'PROGRAM_INVOCATION_FORBIDDEN' });
    await expect(invokeBoundSemanticProgram(agent as any, {} as any, 'tenant-two', binding(0).operationIri,
      '123e4567-e89b-42d3-a456-426614174099', { programBindings: [...effective, { ...binding(1, 'tenant-two'), executorAgentAddress: 'bad' }] }, owner)).rejects.toThrow('INVALID_PROGRAM_BINDING');
  });
});
