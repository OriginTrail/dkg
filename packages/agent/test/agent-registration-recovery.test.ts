// SPDX-License-Identifier: Apache-2.0
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MockChainAdapter } from '@origintrail-official/dkg-chain';
import { DKG_RDF_LITERAL_SAFE_MUTF8_BYTES } from '@origintrail-official/dkg-core';
import { ethers } from 'ethers';
import { DKGAgent, agentFromPrivateKey } from '../src/index.js';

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
    vi.spyOn(agent.store, 'insert').mockRejectedValueOnce(new Error('unavailable'));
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
    const persist = vi.spyOn(agent.store, 'insert');
    await expect(agent.registerAgent('writer', { framework: huge })).rejects.toMatchObject({ code: 'OVERSIZED_RDF_LITERAL' });
    await expect(agent.registerAgent(huge)).rejects.toMatchObject({ code: 'OVERSIZED_RDF_LITERAL' });
    await expect(agent.registerAgent('writer', { framework: '\ud800' })).rejects.toThrow(/framework/);
    expect(persist).not.toHaveBeenCalled();
    expect(await saved()).toBe(before);
    expect(agent.listLocalAgents()).toHaveLength(1);
  });

  it.each(['valid', 'substituted'])('checks a %s self-sovereign encryption proof before replay', async proof => {
    const owner = agentFromPrivateKey(ethers.Wallet.createRandom().privateKey, 'writer');
    const key = owner.workspaceEncryptionKeys[0];
    vi.spyOn(agent.store, 'insert').mockRejectedValueOnce(new Error('offline'));
    await expect(agent.registerAgent('writer', {
      publicKey: owner.publicKey,
      publicEncryptionKey: key.publicEncryptionKey,
      encryptionKeyProof: key.encryptionKeyProof,
    })).rejects.toThrow('offline');
    const address = owner.agentAddress.toLowerCase();
    const entries = JSON.parse(await saved());
    const entry = entries[address];
    expect(entry.pendingRegistration.mode).toBe('self-sovereign');
    expect(entry.workspaceEncryptionKeys).toHaveLength(1);
    expect(entry.workspaceEncryptionKeys[0].privateEncryptionKey).toBeUndefined();
    await agent.store.close();
    if (proof === 'substituted') {
      const other = agentFromPrivateKey(ethers.Wallet.createRandom().privateKey, 'other');
      entry.workspaceEncryptionKeys[0].encryptionKeyProof = other.encryptionKeyProof;
      entry.encryptionKeyProof = other.encryptionKeyProof;
      await writeFile(join(dir, 'agent-keystore.json'), JSON.stringify(entries));
    }
    agent = await boot();
    const bytes = await saved();
    const insert = vi.spyOn(agent.store, 'insert');
    if (proof === 'substituted') {
      await expect(agent.loadAgentsFromStore()).rejects.toThrow(/Invalid pending agent registration/);
      expect(insert).not.toHaveBeenCalled();
      expect(agent.listLocalAgents()).toHaveLength(0);
      expect(agent.resolveAgentByToken(entry.authToken)).toBeUndefined();
      expect(await saved()).toBe(bytes);
    } else {
      await agent.loadAgentsFromStore();
      expect(insert).toHaveBeenCalledWith(expect.arrayContaining([
        expect.objectContaining({ predicate: 'https://dkg.network/ontology#encryptionKeyProof', object: `"${key.encryptionKeyProof}"` }),
      ]));
      expect(agent.resolveAgentByToken(entry.authToken)).toBe(owner.agentAddress);
      expect(agent.listLocalAgents()[0].workspaceEncryptionKeys).toEqual(entry.workspaceEncryptionKeys);
      expect(JSON.parse(await saved())[address].pendingRegistration).toBeUndefined();
    }
  });

  it.each(['rotate', 'revoke'] as const)('%s releases the credential lock before profile publication', async operation => {
    const record = await agent.registerAgent('writer');
    if (operation === 'revoke') await agent.rotateWorkspaceEncryptionKey(record.agentAddress);
    let release!: () => void;
    let entered!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const publishing = new Promise<void>(resolve => { entered = resolve; });
    vi.spyOn(agent, 'publishProfileAfterKeyChange').mockImplementationOnce(async () => {
      entered(); await held; return { published: true };
    }).mockResolvedValueOnce({ published: true });
    const change = operation === 'rotate' ? agent.rotateWorkspaceEncryptionKey(record.agentAddress)
      : agent.revokeWorkspaceEncryptionKey(record.agentAddress, record.workspaceEncryptionKeys[0].encryptionKeyId);
    await publishing;
    // The second operation must acquire the very same address lock before publication resumes.
    let rotated: string | undefined;
    const next = agent.rotateWorkspaceEncryptionKey(record.agentAddress).then(result => { rotated = result.newKeyId; });
    try {
      await vi.waitFor(() => expect(rotated).toBeTruthy(), { timeout: 2500 });
      const entries = JSON.parse(await saved());
      expect(entries[record.agentAddress.toLowerCase()].workspaceEncryptionKeys.at(-1).encryptionKeyId).toBe(rotated);
    } finally {
      release();
      await Promise.all([change, next]);
    }
  });

  it('serializes one address across case variants while another agent can rotate during a held write', async () => {
    const a = await agent.registerAgent('first');
    const b = await agent.registerAgent('second');
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const writing = new Promise<void>(resolve => { entered = resolve; });
    const persist = agent.store.insert.bind(agent.store);
    const writes = vi.spyOn(agent.store, 'insert').mockImplementationOnce(async quads => {
      entered(); await gate; await persist(quads);
    });
    const first = agent.rotateWorkspaceEncryptionKey(a.agentAddress);
    await writing;
    const same = agent.rotateWorkspaceEncryptionKey(a.agentAddress.toLowerCase());
    let independent = false;
    const other = agent.rotateWorkspaceEncryptionKey(b.agentAddress).then(() => { independent = true; });
    try {
      await vi.waitFor(() => expect(independent).toBe(true), { timeout: 2500 });
      const subjects = writes.mock.calls.map(([quads]) => quads.find(q => q.predicate.endsWith('#agentAddress'))?.subject);
      expect(subjects).toEqual([`did:dkg:agent:${a.agentAddress}`, `did:dkg:agent:${b.agentAddress}`]);
    } finally {
      release();
      await Promise.all([first, same, other]);
    }
    const entries = JSON.parse(await saved());
    expect(entries[a.agentAddress.toLowerCase()].workspaceEncryptionKeys).toHaveLength(3);
    expect(entries[b.agentAddress.toLowerCase()].workspaceEncryptionKeys).toHaveLength(2);
  });
});
