import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ethers } from 'ethers';
import { MockChainAdapter } from '@origintrail-official/dkg-chain';
import { DKGAgent } from '../src/index.js';
import { readAgentKeystore, signWorkspaceEncryptionKey } from '../src/agent-keystore.js';
import { EncryptionKeyEnrollments, encryptionKeyEnrollmentPayload, hasVerifiedEncryptionCustody, type EncryptionKeyEnrollment } from '../src/encryption-key-enrollment.js';

const directories: string[] = [];
const agents: DKGAgent[] = [];
afterEach(async () => {
  for (const agent of agents.splice(0)) await agent.stop().catch(() => {});
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true });
});
async function directory() { const dir = await mkdtemp(join(tmpdir(), 'dkg-enrollment-')); directories.push(dir); return dir; }
async function signed(challenge: EncryptionKeyEnrollment, wallet: ethers.HDNodeWallet | ethers.Wallet) {
  return {
    agentAddress: wallet.address, enrollmentId: challenge.enrollmentId,
    ...signWorkspaceEncryptionKey(wallet.address, wallet.privateKey, challenge.publicEncryptionKey),
    custodyProof: await wallet.signMessage(encryptionKeyEnrollmentPayload(challenge)),
  };
}

describe('pending encryption enrollments', () => {
  it('reports an unexpired enrollment for its recipient on this node only, until it is activated', async () => {
    const path = join(await directory(), 'pending.json');
    const wallet = ethers.Wallet.createRandom();
    let now = 1_000_000;
    const enrollments = new EncryptionKeyEnrollments(path, 'receiver', () => now);
    await expect(enrollments.hasPending(wallet.address)).resolves.toBe(false);

    const challenge = await enrollments.prepare(wallet.address);
    await expect(enrollments.hasPending(wallet.address)).resolves.toBe(true);
    await expect(enrollments.hasPending(wallet.address.toLowerCase())).resolves.toBe(true);
    await expect(enrollments.hasPending(ethers.Wallet.createRandom().address)).resolves.toBe(false);
    await expect(new EncryptionKeyEnrollments(path, 'another-node', () => now).hasPending(wallet.address)).resolves.toBe(false);

    now = challenge.expiresAt;
    await expect(enrollments.hasPending(wallet.address)).resolves.toBe(false);

    now = 1_000_000;
    await enrollments.activate(await signed(challenge, wallet), async () => undefined);
    await expect(enrollments.hasPending(wallet.address)).resolves.toBe(false);
  });
});

describe('encryption-only node custody for external agents', () => {
  it('survives pending restart, verifies both proofs, consumes once and never returns private keys', async () => {
    const path = join(await directory(), 'pending.json');
    const wallet = ethers.Wallet.createRandom();
    const challenge = await new EncryptionKeyEnrollments(path, 'receiver').prepare(wallet.address);
    expect(JSON.stringify(challenge)).not.toContain('private');
    if (process.platform !== 'win32') expect((await stat(path)).mode & 0o777).toBe(0o600);
    const restarted = new EncryptionKeyEnrollments(path, 'receiver');
    const persist = vi.fn(async (_publicKey, key) => key.encryptionKeyId);
    const input = await signed(challenge, wallet);
    await expect(restarted.activate(input, persist)).resolves.toBe(challenge.encryptionKeyId);
    expect(ethers.computeAddress(persist.mock.calls[0][0])).toBe(wallet.address);
    expect(persist.mock.calls[0][1].privateEncryptionKey).toBeTruthy();
    await expect(restarted.activate(input, persist)).rejects.toThrow(/completed/);
    expect(persist).toHaveBeenCalledTimes(1);
  });

  it('rejects wrong wallet, node, tampered custody and invalid key proof before persistence', async () => {
    const path = join(await directory(), 'pending.json');
    const service = new EncryptionKeyEnrollments(path, 'receiver');
    const wallet = ethers.Wallet.createRandom();
    const challenge = await service.prepare(wallet.address);
    const input = await signed(challenge, wallet);
    const persist = vi.fn();
    await expect(service.activate(await signed(challenge, ethers.Wallet.createRandom()), persist)).rejects.toThrow(/another node or agent/);
    await expect(new EncryptionKeyEnrollments(path, 'other').activate(input, persist)).rejects.toThrow(/another node/);
    await expect(service.activate({ ...input, custodyProof: await wallet.signMessage(encryptionKeyEnrollmentPayload({ ...challenge, targetPeerId: 'other' })) }, persist)).rejects.toThrow(/valid agent signatures/);
    await expect(service.activate({ ...input, encryptionKeyProof: await ethers.Wallet.createRandom().signMessage('fake') }, persist)).rejects.toThrow(/valid agent signatures/);
    expect(persist).not.toHaveBeenCalled();
  });

  it('rejects expired challenges and retains pending state when durable activation fails', async () => {
    let now = Date.now();
    const path = join(await directory(), 'pending.json');
    const service = new EncryptionKeyEnrollments(path, 'receiver', () => now);
    const wallet = ethers.Wallet.createRandom();
    const challenge = await service.prepare(wallet.address);
    const input = await signed(challenge, wallet);
    await expect(service.activate(input, async () => { throw new Error('disk failure'); })).rejects.toThrow('disk failure');
    now = challenge.expiresAt;
    const persist = vi.fn();
    await expect(service.activate(input, persist)).rejects.toThrow(/expired/);
    expect(persist).not.toHaveBeenCalled();
    const replacement = await service.prepare(wallet.address);
    expect(replacement.enrollmentId).not.toBe(challenge.enrollmentId);
    expect(Object.keys(JSON.parse(await readFile(path, 'utf8')))).toEqual([replacement.enrollmentId]);
  });

  it('accepts only durable custody bound to this agent, peer and active private key', async () => {
    const wallet = ethers.Wallet.createRandom();
    // Activation's short-lived deadline does not expire durable signed consent.
    const service = new EncryptionKeyEnrollments(join(await directory(), 'pending.json'), 'receiver', () => 0);
    const challenge = await service.prepare(wallet.address);
    const entry = await service.activate(await signed(challenge, wallet), async (_publicKey, key) => key);
    expect(challenge.expiresAt).toBeLessThan(Date.now());
    expect(hasVerifiedEncryptionCustody(wallet.address, 'receiver', [entry])).toBe(true);
    expect(hasVerifiedEncryptionCustody(wallet.address, 'other-node', [entry])).toBe(false);
    expect(hasVerifiedEncryptionCustody(ethers.Wallet.createRandom().address, 'receiver', [entry])).toBe(false);
    for (const invalid of [
      { ...entry, custodyAuthorization: undefined },
      { ...entry, revokedAt: new Date().toISOString() },
      { ...entry, privateEncryptionKey: undefined },
      { ...entry, encryptionKeyId: 'another-key' },
      { ...entry, encryptionKeyProof: 'invalid-signature' },
      { ...entry, custodyAuthorization: { ...entry.custodyAuthorization!, custodyProof: 'invalid-signature' } },
    ]) {
      expect(hasVerifiedEncryptionCustody(wallet.address, 'receiver', [invalid])).toBe(false);
    }
  });

  it('does not advertise or activate a key if durable keystore persistence fails', async () => {
    const agent = await DKGAgent.create({ name: 'failure', dataDir: await directory(), listenHost: '127.0.0.1', listenPort: 0, chainAdapter: new MockChainAdapter() });
    agents.push(agent);
    await agent.start();
    const wallet = ethers.Wallet.createRandom();
    const challenge = await agent.prepareEncryptionKeyEnrollment(wallet.address);
    const persist = vi.spyOn(agent.store, 'insert');
    const blocker = join(await directory(), 'not-a-directory');
    await writeFile(blocker, 'blocked');
    const write = vi.spyOn(agent as any, 'keystorePath').mockReturnValue(join(blocker, 'agent-keystore.json'));
    const input = await signed(challenge, wallet);
    await expect(agent.activateEncryptionKeyEnrollment(input)).rejects.toMatchObject({ name: 'AgentKeystoreReadError', reason: 'read' });
    expect(persist).not.toHaveBeenCalled();
    expect(agent.hasLocalAgent(wallet.address)).toBe(false);
    write.mockRestore();
    await expect(agent.activateEncryptionKeyEnrollment(input)).resolves.toMatchObject({ agentAddress: wallet.address });
  });

  it('retains saved enrollment through an RDF failure, rotation and retry', async () => {
    const dataDir = await directory();
    const agent = await DKGAgent.create({ name: 'rdf-retry', dataDir, listenHost: '127.0.0.1', listenPort: 0, chainAdapter: new MockChainAdapter() });
    agents.push(agent);
    await agent.start();
    const original = await agent.registerAgent('custody-owner');
    const address = original.agentAddress;
    const challenge = await agent.prepareEncryptionKeyEnrollment(address);
    const input = await signed(challenge, new ethers.Wallet(original.privateKey!));
    const pending = new EncryptionKeyEnrollments(join(dataDir, 'encryption-enrollments.json'), agent.peerId);
    const saved = async () => {
      const memory = agent.listLocalAgents().find(record => record.agentAddress === address);
      const disk = (await readAgentKeystore(join(dataDir, 'agent-keystore.json')))[address.toLowerCase()];
      const keys = [memory, disk].map(record =>
        record?.workspaceEncryptionKeys?.filter(key => key.encryptionKeyId === challenge.encryptionKeyId));
      for (const entries of keys) {
        expect(entries).toHaveLength(1);
        expect(entries![0]).toMatchObject({
          publicEncryptionKey: challenge.publicEncryptionKey, privateEncryptionKey: expect.any(String),
        });
      }
      const privateKey = keys[0]![0]!.privateEncryptionKey;
      expect(privateKey).toBeTruthy();
      expect(keys[1]![0]!.privateEncryptionKey).toBe(privateKey);
      return privateKey;
    };

    const rdf = vi.spyOn(agent.store, 'insert').mockRejectedValueOnce(new Error('RDF unavailable'));
    await expect(agent.activateEncryptionKeyEnrollment(input)).rejects.toThrow('RDF unavailable');
    expect(rdf).toHaveBeenCalledOnce();
    rdf.mockRestore();
    const committedKey = await saved();
    expect(await pending.hasPending(address)).toBe(true);
    await agent.rotateWorkspaceEncryptionKey(address);
    expect(await saved()).toBe(committedKey);
    expect(await pending.hasPending(address)).toBe(true);
    await expect(agent.activateEncryptionKeyEnrollment(input)).resolves.toMatchObject({ encryptionKeyId: challenge.encryptionKeyId });
    expect(await saved()).toBe(committedKey);
    expect(await pending.hasPending(address)).toBe(false);
  });

  it('serializes enrollment activation with rotation and preserves both keys and revocation', async () => {
    const dataDir = await directory();
    const agent = await DKGAgent.create({ name: 'overlap', dataDir, listenHost: '127.0.0.1', listenPort: 0, chainAdapter: new MockChainAdapter() });
    agents.push(agent); await agent.start();
    const original = await agent.registerAgent('custody-owner');
    const oldKeyId = original.workspaceEncryptionKeys[0].encryptionKeyId;
    const challenge = await agent.prepareEncryptionKeyEnrollment(original.agentAddress);
    const input = await signed(challenge, new ethers.Wallet(original.privateKey!));
    let entered!: () => void, release!: () => void;
    const saving = new Promise<void>(resolve => { entered = resolve; });
    const held = new Promise<void>(resolve => { release = resolve; });
    const save = agent.saveToKeystore.bind(agent);
    let blocked = false;
    const writes = vi.spyOn(agent, 'saveToKeystore').mockImplementation(async (record, options) => {
      if (!blocked && record.workspaceEncryptionKeys.some(key => key.encryptionKeyId === challenge.encryptionKeyId)) {
        blocked = true; entered(); await held;
      }
      return save(record, options);
    });
    const activation = agent.activateEncryptionKeyEnrollment(input);
    await saving;
    const rotation = agent.rotateWorkspaceEncryptionKey(original.agentAddress, { retireOld: true });
    let writesBeforeRelease: number;
    try { await new Promise(resolve => setImmediate(resolve)); writesBeforeRelease = writes.mock.calls.length; }
    finally { release(); }
    const [activated, rotated] = await Promise.all([activation, rotation]);
    expect(writesBeforeRelease).toBe(1);
    const current = agent.listLocalAgents().find(record => record.agentAddress === original.agentAddress)!;
    const disk = JSON.parse(await readFile(join(dataDir, 'agent-keystore.json'), 'utf8'))[original.agentAddress.toLowerCase()];
    const expected = new Set([oldKeyId, activated.encryptionKeyId, rotated.newKeyId]);
    for (const record of [current, disk]) {
      expect(new Set(record.workspaceEncryptionKeys.map((key: { encryptionKeyId: string }) => key.encryptionKeyId))).toEqual(expected);
      expect(record.workspaceEncryptionKeys.find((key: { encryptionKeyId: string }) => key.encryptionKeyId === oldKeyId))
        .toMatchObject({ revokedAt: expect.any(String), revocationProof: expect.any(String) });
      expect(record.workspaceEncryptionKeys.find((key: { encryptionKeyId: string }) => key.encryptionKeyId === activated.encryptionKeyId))
        .toMatchObject({ privateEncryptionKey: expect.any(String) });
    }
    expect(rotated.retiredKeyId).toBe(oldKeyId);
    writes.mockRestore();
  });

  it('restores encryption custody with no signing key, token, default identity or graph grants', async () => {
    const dataDir = await directory();
    const agent = await DKGAgent.create({ name: 'receiver', dataDir, listenHost: '127.0.0.1', listenPort: 0, chainAdapter: new MockChainAdapter() });
    agents.push(agent);
    await agent.start();
    const wallet = ethers.Wallet.createRandom();
    const originalDefault = (agent as any).defaultAgentAddress;
    const challenge = await agent.prepareEncryptionKeyEnrollment(wallet.address);
    expect(agent.hasLocalAgent(wallet.address)).toBe(false);
    const result = await agent.activateEncryptionKeyEnrollment(await signed(challenge, wallet));
    expect(JSON.stringify(result)).not.toContain('private');
    const keystore = JSON.parse(await readFile(join(dataDir, 'agent-keystore.json'), 'utf8'));
    expect(keystore[wallet.address.toLowerCase()].privateKey).toBeUndefined();
    expect(keystore[wallet.address.toLowerCase()].authToken).toBe('');
    expect(keystore[wallet.address.toLowerCase()].workspaceEncryptionKeys[0].privateEncryptionKey).toBeTruthy();
    (agent as any).localAgents.clear();
    await agent.loadAgentsFromStore();
    const record = (agent as any).localAgents.get(wallet.address);
    expect(record.mode).toBe('self-sovereign');
    expect(record.privateKey).toBeUndefined();
    expect(record.workspaceEncryptionKeys[0].privateEncryptionKey).toBeTruthy();
    expect(agent.hasAuthorizedWorkspaceEncryptionCustodyForAddress(wallet.address)).toBe(true);
    expect(agent.hasAuthorizedWorkspaceEncryptionCustodyForAddress(ethers.Wallet.createRandom().address)).toBe(false);
    expect((agent as any).defaultAgentAddress).toBe(originalDefault);
    expect((agent as any).localApprovedAgentByCG.size).toBe(0);
    await expect(agent.signJoinRequest('private-data', wallet.address)).rejects.toThrow(/custodial|private key/i);
    const host = await agent.registerAgent('replication-host');
    const outsideGraph = await agent.registerAgent('outside-graph');
    (agent as any).defaultAgentAddress = outsideGraph.agentAddress;
    await agent.createContextGraph({ id: 'shared-programs', name: 'Programs', accessPolicy: 1,
      callerAgentAddress: host.agentAddress, allowedAgents: [host.agentAddress, wallet.address] });
    (agent as any).localApprovedAgentByCG.set('shared-programs', wallet.address.toLowerCase());
    await expect(agent.findLocalAgentForContextGraph('shared-programs')).resolves.toBe(host.agentAddress);
    const request = JSON.parse(new TextDecoder().decode(await agent.buildSyncRequest('shared-programs', 0, 10, false, 'curator-peer', 'meta')));
    expect(request.requesterAgentAddress).toBe(host.agentAddress);
    expect(request.requesterSignatureR).toMatch(/^0x/);
    // HTTP callers retain their identity; selection above is only node-owned sync.
    expect(agent.getCustodialAgentPrivateKey(wallet.address)).toBeUndefined();
  });
});
