// SPDX-License-Identifier: Apache-2.0
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MockChainAdapter } from '@origintrail-official/dkg-chain';
import { DKG_RDF_LITERAL_SAFE_MUTF8_BYTES } from '@origintrail-official/dkg-core';
import { DKGAgent } from '../src/index.js';

describe('durable agent registration', () => {
  let dir: string;
  let agent: DKGAgent;
  const boot = () => DKGAgent.create({ name: 'registry', dataDir: dir, chainAdapter: new MockChainAdapter() });
  const saved = () => readFile(join(dir, 'agent-keystore.json'), 'utf8');

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'dkg-registration-rdf-'));
    agent = await boot();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await agent.store.close();
    await rm(dir, { recursive: true, force: true });
  });

  it('round-trips quoted metadata through the persistent store and replay after an interrupted write', async () => {
    const framework = 'my"framework\\branch\nnew\tline';
    const name = 'writer "one" ^^ test';
    const original = await agent.registerAgent(name, { framework });
    vi.spyOn(agent, 'persistAgentToStore').mockRejectedValueOnce(new Error('unavailable'));
    await expect(agent.registerAgent('second', { framework })).rejects.toThrow('unavailable');
    await agent.store.close();
    agent = await boot();
    await agent.loadAgentsFromStore();
    await agent.reconcileDefaultAgent();
    expect(agent.listLocalAgents()).toEqual(expect.arrayContaining([
      expect.objectContaining({ agentAddress: original.agentAddress, name, framework }),
      expect.objectContaining({ name: 'second', framework }),
    ]));
    await expect(agent.registerAgent(name)).rejects.toThrow(/already/);
  });

  it('rejects oversized and malformed RDF fields before saving or activating a registration', async () => {
    await agent.registerAgent('existing');
    const before = await saved();
    const huge = 'x'.repeat(DKG_RDF_LITERAL_SAFE_MUTF8_BYTES + 1);
    const persist = vi.spyOn(agent, 'persistAgentToStore');
    await expect(agent.registerAgent('writer', { framework: huge })).rejects.toMatchObject({ code: 'OVERSIZED_RDF_LITERAL' });
    await expect(agent.registerAgent(huge)).rejects.toMatchObject({ code: 'OVERSIZED_RDF_LITERAL' });
    await expect(agent.registerAgent('writer', { framework: '\ud800' })).rejects.toThrow(/framework/);
    expect(persist).not.toHaveBeenCalled();
    expect(await saved()).toBe(before);
    expect(agent.listLocalAgents()).toHaveLength(1);
  });

  it('serializes one address across case variants while another agent can rotate during a held write', async () => {
    const a = await agent.registerAgent('first');
    const b = await agent.registerAgent('second');
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const writing = new Promise<void>(resolve => { entered = resolve; });
    const persist = agent.persistAgentToStore.bind(agent);
    const writes = vi.spyOn(agent, 'persistAgentToStore').mockImplementationOnce(async record => {
      entered(); await gate; await persist(record);
    });
    const first = agent.rotateWorkspaceEncryptionKey(a.agentAddress);
    await writing;
    const same = agent.rotateWorkspaceEncryptionKey(a.agentAddress.toLowerCase());
    let independent = false;
    const other = agent.rotateWorkspaceEncryptionKey(b.agentAddress).then(() => { independent = true; });
    try {
      await vi.waitFor(() => expect(independent).toBe(true), { timeout: 2500 });
      expect(writes.mock.calls.map(([record]) => record.agentAddress)).toEqual([a.agentAddress, b.agentAddress]);
    } finally {
      release();
      await Promise.all([first, same, other]);
    }
    const entries = JSON.parse(await saved());
    expect(entries[a.agentAddress.toLowerCase()].workspaceEncryptionKeys).toHaveLength(3);
    expect(entries[b.agentAddress.toLowerCase()].workspaceEncryptionKeys).toHaveLength(2);
  });
});
