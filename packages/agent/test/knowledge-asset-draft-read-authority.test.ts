// SPDX-License-Identifier: Apache-2.0
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { MockChainAdapter } from '@origintrail-official/dkg-chain';
import { contextGraphDataGraphUri, contextGraphMetaUri, DKG_ONTOLOGY } from '@origintrail-official/dkg-core';
import { OxigraphStore } from '@origintrail-official/dkg-storage';
import { DKGAgent, KaNumberAllocator } from '../src/index.js';
import { makeTestKaNumberStore } from './_helpers/ka-allocator.js';
import { resolveKnowledgeAssetRead, resolveKnowledgeAssetReadTarget, type KnowledgeAssetReadInput, type KnowledgeAssetReadOptions } from '../src/knowledge-asset-read-resolution.js';

const CG = 'draft-read-authority-owner';

describe('dedicated draft authority retains the general graph-read contract', () => {
  const store = new OxigraphStore();
  let agent: DKGAgent;
  let owner: string;
  let other: string;
  beforeAll(async () => {
    agent = await DKGAgent.create({ name: CG, store, chainAdapter: new MockChainAdapter(),
      kaNumberAllocator: new KaNumberAllocator(makeTestKaNumberStore()), nodeRole: 'edge', listenHost: '127.0.0.1', listenPort: 0 });
    await agent.start();
    owner = (await agent.registerAgent('owner')).agentAddress;
    other = (await agent.registerAgent('other')).agentAddress;
    await agent.createContextGraph({ id: CG, name: CG, accessPolicy: 1, callerAgentAddress: owner });
    await store.deleteByPattern({ graph: contextGraphMetaUri(CG), subject: contextGraphDataGraphUri(CG),
      predicate: DKG_ONTOLOGY.DKG_ALLOWED_AGENT });
    await agent.renameContextGraph(CG, CG, owner);
    await agent.assertion.create(CG, `${other}:5`, { agentAddress: owner });
    expect(await agent.resolveContextGraphReadAuthority(CG, { callerAgentAddress: owner }))
      .toMatchObject({ outcome: 'allowed', grantScope: 'node', source: 'legacy-local' });
  });
  const readDraftAuthority = async (options: KnowledgeAssetReadOptions, target: Partial<Pick<KnowledgeAssetReadInput, 'cg' | 'name' | 'agentAddress' | 'layer' | 'subGraphName'>> = {}) =>
    (await resolveKnowledgeAssetRead(agent, { cg: CG, name: 'asset', agentAddress: owner, kind: 'identifier', lookup: 'quads', ...target }, options)).decision;
  afterAll(async () => { try { await agent?.stop(); } finally { await store.close(); } });

  it('narrows the node grant only for the real curator own draft lane', async () => {
    expect(await readDraftAuthority({ callerAgentAddress: owner }))
      .toMatchObject({ outcome: 'allowed', grantScope: 'caller', reason: 'local-curator-draft' });
    for (const [callerAgentAddress, agentAddress] of [[owner, undefined], [owner, other], [other, other]]) {
      expect(await readDraftAuthority({ callerAgentAddress }, { agentAddress }))
        .toMatchObject({ outcome: 'allowed', grantScope: 'node' });
    }
    expect(await agent.resolveContextGraphReadAuthority(CG, { callerAgentAddress: owner }))
      .toMatchObject({ outcome: 'allowed', grantScope: 'node' });
  });

  it('does not promote node scope from curator evidence without local-create provenance', async () => {
    expect(agent.curatorDidMatchesChecksumAgent((await agent.getContextGraphCurator(CG)) ?? undefined, owner)).toBe(true);
    const local = vi.spyOn(agent, 'isLocalFirstUnregisteredContextGraph').mockResolvedValue(false);
    try {
      expect(await readDraftAuthority({
        callerAgentAddress: owner,
      })).toMatchObject({ outcome: 'allowed', grantScope: 'node', source: 'legacy-local' });
      expect(local).toHaveBeenCalledWith(CG);
    } finally { local.mockRestore(); }
  });

  it('requires the caller-lane literal lifecycle before overriding a foreign compact alias', async () => {
    expect(await readDraftAuthority({
      callerAgentAddress: owner,
    }, { name: `${other}:5` })).toMatchObject({ outcome: 'allowed', grantScope: 'caller' });
    expect(await readDraftAuthority({
      callerAgentAddress: owner,
    }, { name: `${other}:6` })).toMatchObject({ outcome: 'allowed', grantScope: 'node' });
  });

  it('settles graph authority before any literal or curator lookup', async () => {
    const authority = vi.spyOn(agent, 'resolveContextGraphReadAuthority').mockResolvedValueOnce({
      outcome: 'denied', source: 'registered-chain', reason: 'not-a-member', grantScope: 'none', metadataBootstrap: 'forbidden',
    });
    const meta = vi.spyOn(agent, 'getCgMeta');
    const assertion = agent.assertion;
    const history = vi.spyOn(assertion, 'history');
    const facade = vi.spyOn(agent, 'assertion', 'get').mockReturnValue(assertion);
    try {
      expect(await resolveKnowledgeAssetRead(agent, { cg: CG, name: `${other}:5`, agentAddress: owner, kind: 'identifier', lookup: 'descriptor' },
        { callerAgentAddress: owner })).toMatchObject({ decision: { outcome: 'denied' }, target: null });
      expect(meta).not.toHaveBeenCalled();
      expect(history).not.toHaveBeenCalled();
    } finally { facade.mockRestore(); history.mockRestore(); meta.mockRestore(); authority.mockRestore(); }
  });

  it('uses one caller-lane literal lookup for admission and the resolved resource', async () => {
    const assertion = agent.assertion;
    const history = vi.spyOn(assertion, 'history');
    const facade = vi.spyOn(agent, 'assertion', 'get').mockReturnValue(assertion);
    try {
      expect(await resolveKnowledgeAssetRead(agent, { cg: CG, name: `${other}:5`, agentAddress: owner, kind: 'identifier', lookup: 'descriptor' },
        { callerAgentAddress: owner })).toMatchObject({ decision: { grantScope: 'caller' }, target: { name: `${other}:5` } });
      expect(history).toHaveBeenCalledTimes(1);
    } finally { facade.mockRestore(); history.mockRestore(); }
  });

  it('looks up an operator-selected resource without manufacturing authority or reading curator provenance', async () => {
    const authority = vi.spyOn(agent, 'resolveContextGraphReadAuthority').mockRejectedValue(new Error('not a domain admission'));
    const meta = vi.spyOn(agent, 'getCgMeta');
    const curator = vi.spyOn(agent, 'getContextGraphCurator');
    const assertion = agent.assertion;
    const history = vi.spyOn(assertion, 'history');
    const facade = vi.spyOn(agent, 'assertion', 'get').mockReturnValue(assertion);
    try {
      const target = await resolveKnowledgeAssetReadTarget(agent, { cg: CG, name: `${other}:5`, agentAddress: owner,
        kind: 'identifier', lookup: 'descriptor' });
      expect(target).toMatchObject({ name: `${other}:5`, descriptor: { name: `${other}:5`, agentAddress: owner } });
      expect(target).not.toHaveProperty('decision');
      expect(authority).not.toHaveBeenCalled();
      expect(meta).not.toHaveBeenCalled();
      expect(curator).not.toHaveBeenCalled();
      expect(history).toHaveBeenCalledExactlyOnceWith(CG, `${other}:5`, { agentAddress: owner, subGraphName: undefined });
    } finally { facade.mockRestore(); history.mockRestore(); curator.mockRestore(); meta.mockRestore(); authority.mockRestore(); }
  });

  it('admits an owner-normalized literal without an assertion lookup', async () => {
    const name = `${other}:987654`;
    const assertion = agent.assertion;
    const history = vi.spyOn(assertion, 'history');
    const facade = vi.spyOn(agent, 'assertion', 'get').mockReturnValue(assertion);
    try {
      expect(await resolveKnowledgeAssetRead(agent, { cg: CG, name, agentAddress: owner, layer: 'wm', kind: 'literal', lookup: 'none' },
        { callerAgentAddress: owner })).toMatchObject({ decision: { grantScope: 'caller' },
        target: { kind: 'name', name, agentAddress: owner, descriptor: null } });
      expect(history).not.toHaveBeenCalled();
    } finally { facade.mockRestore(); history.mockRestore(); }
  });

  it.each(['caller', 'public', 'node'] as const)('correlates %s scope with KA admission before resource reads', async grantScope => {
    const authority = vi.spyOn(agent, 'resolveContextGraphReadAuthority').mockResolvedValue({
      outcome: 'allowed', grantScope, source: 'registered-chain', reason: 'scope-matrix', metadataBootstrap: 'eligible',
    });
    const assertion = agent.assertion;
    const history = vi.spyOn(assertion, 'history');
    const facade = vi.spyOn(agent, 'assertion', 'get').mockReturnValue(assertion);
    try {
      const result = await resolveKnowledgeAssetRead(agent, { cg: CG, name: 'asset', agentAddress: owner,
        kind: 'identifier', lookup: 'descriptor' }, { callerAgentAddress: other });
      expect(result.outcome).toBe(grantScope === 'node' ? 'refused' : 'admitted');
      expect(result.target === null).toBe(grantScope === 'node');
      expect(history).toHaveBeenCalledTimes(grantScope === 'node' ? 0 : 1);
      const anonymous = await resolveKnowledgeAssetRead(agent, { cg: CG, name: 'asset', kind: 'literal', lookup: 'none' }, {});
      expect(anonymous.outcome).toBe('admitted');
      expect(anonymous.target).toMatchObject({ name: 'asset' });
    } finally { facade.mockRestore(); history.mockRestore(); authority.mockRestore(); }
  });

  it('does not fall through to an alias after cancellation during its literal lookup', async () => {
    const controller = new AbortController();
    const reason = new Error('caller disconnected during literal history');
    const assertion = agent.assertion;
    const history = vi.spyOn(assertion, 'history').mockImplementationOnce(async () => {
      controller.abort(reason);
      return null;
    });
    const alias = vi.spyOn(assertion, 'resolveByKaId');
    const facade = vi.spyOn(agent, 'assertion', 'get').mockReturnValue(assertion);
    try {
      await expect(resolveKnowledgeAssetRead(agent, { cg: CG, name: `${owner}:55`, agentAddress: owner, kind: 'identifier', lookup: 'descriptor' },
        { callerAgentAddress: owner, signal: controller.signal })).rejects.toBe(reason);
      expect(alias).not.toHaveBeenCalled();
    } finally { facade.mockRestore(); alias.mockRestore(); history.mockRestore(); }
  });

  it('returns unavailable when later provenance read fails after real node authority settled', async () => {
    const originalAuthority = agent.resolveContextGraphReadAuthority.bind(agent);
    const originalMeta = agent.getCgMeta.bind(agent);
    let settled = false;
    const authority = vi.spyOn(agent, 'resolveContextGraphReadAuthority').mockImplementation(async (...args) => {
      const decision = await originalAuthority(...args);
      expect(decision).toMatchObject({ outcome: 'allowed', grantScope: 'node' });
      settled = true;
      return decision;
    });
    const meta = vi.spyOn(agent, 'getCgMeta').mockImplementation(async (...args) => {
      if (settled) throw new Error('draft metadata unavailable');
      return originalMeta(...args);
    });
    try {
      expect(await readDraftAuthority({ callerAgentAddress: owner }))
        .toMatchObject({ outcome: 'unavailable', source: 'legacy-local', reason: 'draft-provenance-unavailable' });
    } finally { meta.mockRestore(); authority.mockRestore(); }
  });

  it('keeps caller cancellation after held provenance as cancellation', async () => {
    const controller = new AbortController();
    const originalMeta = agent.getCgMeta.bind(agent);
    const originalAuthority = agent.resolveContextGraphReadAuthority.bind(agent);
    let settled = false;
    const authority = vi.spyOn(agent, 'resolveContextGraphReadAuthority').mockImplementation(async (...args) => {
      const decision = await originalAuthority(...args); settled = true; return decision;
    });
    const reason = new Error('caller disconnected');
    const meta = vi.spyOn(agent, 'getCgMeta').mockImplementation(async (...args) => {
      const result = await originalMeta(...args);
      if (settled) controller.abort(reason);
      return result;
    });
    try {
      await expect(readDraftAuthority({
        callerAgentAddress: owner, signal: controller.signal,
      })).rejects.toBe(reason);
    } finally { meta.mockRestore(); authority.mockRestore(); }
  });
});

describe('the drafts of the agents of one node', () => {
  const graph = 'draft-readers';
  const store = new OxigraphStore();
  let agent: DKGAgent;
  let owner: string;
  let member: string;
  const read = (callerAgentAddress: string, target: Partial<KnowledgeAssetReadInput>, options: KnowledgeAssetReadOptions = {}) =>
    resolveKnowledgeAssetRead(agent, { cg: graph, name: 'draft', agentAddress: owner, kind: 'identifier', lookup: 'descriptor', ...target } as KnowledgeAssetReadInput,
      { callerAgentAddress, ...options });

  beforeAll(async () => {
    agent = await DKGAgent.create({ name: graph, store, chainAdapter: new MockChainAdapter(),
      kaNumberAllocator: new KaNumberAllocator(makeTestKaNumberStore()), nodeRole: 'edge', listenHost: '127.0.0.1', listenPort: 0 });
    await agent.start();
    owner = (await agent.registerAgent('owner')).agentAddress;
    await agent.reconcileDefaultAgent();
    expect(agent.getDefaultAgentAddress()).toBe(owner);
    member = (await agent.registerAgent('member')).agentAddress;
    await agent.createContextGraph({ id: graph, name: graph, accessPolicy: 1, callerAgentAddress: owner, allowedAgents: [owner, member] });
    for (const name of ['draft', 'shared']) {
      await agent.assertion.create(graph, name, { agentAddress: owner });
      await agent.assertion.write(graph, name, [{ subject: `urn:asset:${name}`, predicate: 'http://schema.org/name', object: `"${name}"`, graph: '' }], { agentAddress: owner });
      await agent.assertion.finalize(graph, name, { agentAddress: owner, authorAgentAddress: owner });
    }
    await agent.assertion.promote(graph, 'shared', { agentAddress: owner, authorAgentAddress: owner });
  });
  afterAll(async () => { try { await agent?.stop(); } finally { await store.close(); } });

  it('gives an agent its own draft in any letter case, the default agent also under the peer ID of the node', async () => {
    for (const agentAddress of [owner, owner.toLowerCase(), agent.peerId]) {
      expect(await read(owner, { agentAddress, lookup: 'quads', layer: 'wm' })).toMatchObject({ outcome: 'admitted', target: { agentAddress } });
    }
    expect(await read(owner, {})).toMatchObject({ outcome: 'admitted', target: { descriptor: { name: 'draft', status: 'wm-sealed' } } });
  });

  it.each([
    ['its quads', { lookup: 'quads' }], ['its descriptor', { layer: 'wm' }], ['a literal name', { kind: 'literal', lookup: 'none', layer: 'wm' }],
  ] as const)('refuses a draft read that names another agent before any lookup: %s', async (_what, target) => {
    const assertion = agent.assertion;
    const history = vi.spyOn(assertion, 'history');
    const facade = vi.spyOn(agent, 'assertion', 'get').mockReturnValue(assertion);
    try {
      expect(await read(member, target as Partial<KnowledgeAssetReadInput>)).toMatchObject({ outcome: 'refused', target: null });
      expect(await read(member, { ...target, agentAddress: agent.peerId } as Partial<KnowledgeAssetReadInput>)).toMatchObject({ outcome: 'refused' });
      expect(history).not.toHaveBeenCalled();
    } finally { facade.mockRestore(); history.mockRestore(); }
  });

  it('has no descriptor for the draft of another agent, by name or by number', async () => {
    const number = (await read(owner, {})).target?.descriptor?.kaNumber;
    expect(number).toBeDefined();
    const byNumber = { name: `${owner}:${number}`, agentAddress: member };
    expect(await read(member, {})).toMatchObject({ outcome: 'admitted', target: { name: 'draft', descriptor: null } });
    for (const lookup of ['descriptor', 'quads'] as const) {
      expect(await read(member, { ...byNumber, lookup })).toMatchObject({ outcome: 'admitted', target: { name: byNumber.name, descriptor: null } });
    }
    expect(await read(owner, { ...byNumber, agentAddress: owner })).toMatchObject({ target: { name: 'draft', descriptor: { status: 'wm-sealed' } } });
  });

  it('keeps the descriptor of a shared asset open to the readers of the graph', async () => {
    expect(await read(member, { name: 'shared' })).toMatchObject({ outcome: 'admitted', target: { descriptor: { name: 'shared', status: 'swm-shared' } } });
  });

  it('lets a caller that administers the node name any agent', async () => {
    for (const target of [{ lookup: 'quads', layer: 'wm' }, { lookup: 'descriptor' }] as const) {
      expect(await read(member, target, { readsEveryDraft: true })).toMatchObject({ outcome: 'admitted', target: { agentAddress: owner } });
    }
  });
});
