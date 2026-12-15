import { afterEach, describe, expect, it, vi } from 'vitest';
import { chmod, stat, mkdtemp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { ethers } from 'ethers';
import { MockChainAdapter } from '@origintrail-official/dkg-chain';
import {
  DKGAgent, agentFromPrivateKey, appendCustodialWorkspaceEncryptionKey,
  revokeCustodialWorkspaceEncryptionKey,
} from '../src/index.js';

/** A keystore save fails at the rename onto a path set here: its temp file was written and synced. */
const failingSyncs = vi.hoisted(() => new Set<string>());
const failingReplaces = vi.hoisted(() => new Map<string, Error>());
vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    open: async (...args: Parameters<typeof actual.open>) => {
      const handle = await actual.open(...args);
      if (failingSyncs.delete(String(args[0]))) {
        handle.sync = async () => { throw Object.assign(new Error('directory sync failed'), { code: 'EIO' }); };
      }
      return handle;
    },
    rename: async (from: string, to: string) => {
      const failure = failingReplaces.get(to);
      if (!failure) return actual.rename(from, to);
      failingReplaces.delete(to);
      throw failure;
    },
  };
});

/** Files a keystore save left beside the keystore, such as its temp files. */
const keystoreSiblings = async (dir: string) =>
  (await readdir(dir)).filter(name => name.startsWith('agent-keystore.json.'));

const dirs: string[] = [];
const agents: DKGAgent[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  failingSyncs.clear();
  failingReplaces.clear();
  await Promise.all(agents.splice(0).map(agent => agent.store.close()));
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function coldAgent(privateKey: string, dataDir: string): Promise<DKGAgent> {
  const agent = await DKGAgent.create({
    name: 'preserved-owner',
    dataDir,
    chainAdapter: new MockChainAdapter(),
    chainConfig: {
      rpcUrl: 'http://127.0.0.1:8545',
      hubAddress: ethers.ZeroAddress,
      operationalKeys: [privateKey],
    },
  });
  agents.push(agent);
  return agent;
}

function digest(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

describe('cold default-agent registration with an existing keystore', () => {
  it('keeps the existing agent token and workspace encryption key byte-for-byte', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dkg-preserved-agent-'));
    dirs.push(dir);
    const wallet = ethers.Wallet.createRandom();
    const original = agentFromPrivateKey(wallet.privateKey, 'preserved-owner');
    const path = join(dir, 'agent-keystore.json');
    const before = JSON.stringify({
      [wallet.address.toLowerCase()]: {
        authToken: original.authToken,
        privateKey: wallet.privateKey,
        workspaceEncryptionKeys: original.workspaceEncryptionKeys,
        encryptionKeyAlgorithm: original.encryptionKeyAlgorithm,
        publicEncryptionKey: original.publicEncryptionKey,
        privateEncryptionKey: original.privateEncryptionKey,
        encryptionKeyProof: original.encryptionKeyProof,
      },
    }, null, 2);
    await writeFile(path, before);

    const agent = await coldAgent(wallet.privateKey, dir);
    await agent.autoRegisterDefaultAgent();

    const digest = (value: string) => createHash('sha256').update(value).digest('hex');
    expect(digest(await readFile(path, 'utf8'))).toBe(digest(before));
    const registered = (agent as any).localAgents.get(wallet.address);
    expect(registered.authToken).toBe(original.authToken);
    expect(registered.workspaceEncryptionKeys).toEqual(original.workspaceEncryptionKeys);
  });

  it.each(['lowercase', 'checksum'])('upgrades a %s legacy entry without changing its identity', async addressCase => {
    const dir = await mkdtemp(join(tmpdir(), 'dkg-legacy-agent-'));
    dirs.push(dir);
    const wallet = ethers.Wallet.createRandom();
    const original = agentFromPrivateKey(wallet.privateKey, 'preserved-owner');
    const path = join(dir, 'agent-keystore.json');
    await writeFile(path, JSON.stringify({
      [addressCase === 'checksum' ? wallet.address : wallet.address.toLowerCase()]: {
        authToken: original.authToken,
        privateKey: wallet.privateKey,
      },
    }));
    const agent = await coldAgent(wallet.privateKey, dir);
    const persist = vi.spyOn(agent, 'persistAgentToStore');

    await agent.autoRegisterDefaultAgent();

    const registered = (agent as any).localAgents.get(wallet.address);
    const contents = JSON.parse(await readFile(path, 'utf8'));
    expect(Object.keys(contents)).toEqual([wallet.address.toLowerCase()]);
    const upgraded = contents[wallet.address.toLowerCase()];
    expect(registered.agentAddress).toBe(wallet.address);
    expect(registered.authToken).toBe(original.authToken);
    expect(upgraded.authToken).toBe(original.authToken);
    expect(upgraded.workspaceEncryptionKeys).toHaveLength(1);
    expect(upgraded.workspaceEncryptionKeys[0].privateEncryptionKey).toBeTruthy();
    expect(persist).toHaveBeenCalledOnce();
  });

  it('restores a v1 singular workspace key without replacing it', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dkg-v1-agent-'));
    dirs.push(dir);
    const wallet = ethers.Wallet.createRandom();
    const original = agentFromPrivateKey(wallet.privateKey, 'preserved-owner');
    const path = join(dir, 'agent-keystore.json');
    const before = JSON.stringify({
      [wallet.address.toLowerCase()]: {
        authToken: original.authToken,
        privateKey: wallet.privateKey,
        encryptionKeyAlgorithm: original.encryptionKeyAlgorithm,
        publicEncryptionKey: original.publicEncryptionKey,
        privateEncryptionKey: original.privateEncryptionKey,
        encryptionKeyProof: original.encryptionKeyProof,
      },
    });
    await writeFile(path, before);
    const agent = await coldAgent(wallet.privateKey, dir);

    await agent.autoRegisterDefaultAgent();

    const registered = (agent as any).localAgents.get(wallet.address);
    expect(registered.authToken).toBe(original.authToken);
    expect(registered.workspaceEncryptionKeys[0].publicEncryptionKey)
      .toBe(original.publicEncryptionKey);
    expect(registered.workspaceEncryptionKeys[0].privateEncryptionKey)
      .toBe(original.privateEncryptionKey);
    expect(digest(await readFile(path))).toBe(digest(before));
  });

  it('restores mixed public-only and owned active keys when one key is locally owned', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dkg-mixed-agent-'));
    dirs.push(dir);
    const wallet = ethers.Wallet.createRandom();
    const original = agentFromPrivateKey(wallet.privateKey, 'preserved-owner');
    const owned = agentFromPrivateKey(wallet.privateKey, 'second-key');
    const path = join(dir, 'agent-keystore.json');
    const before = JSON.stringify({
      [wallet.address.toLowerCase()]: {
        authToken: original.authToken,
        privateKey: wallet.privateKey,
        workspaceEncryptionKeys: [
          { ...original.workspaceEncryptionKeys[0], privateEncryptionKey: undefined },
          owned.workspaceEncryptionKeys[0],
        ],
      },
    });
    await writeFile(path, before);
    const agent = await coldAgent(wallet.privateKey, dir);

    await agent.autoRegisterDefaultAgent();

    const registered = (agent as any).localAgents.get(wallet.address);
    expect(registered.authToken).toBe(original.authToken);
    expect(registered.workspaceEncryptionKeys).toHaveLength(2);
    expect(registered.workspaceEncryptionKeys[0].privateEncryptionKey).toBeUndefined();
    expect(registered.workspaceEncryptionKeys[1].privateEncryptionKey)
      .toBe(owned.workspaceEncryptionKeys[0].privateEncryptionKey);
    expect(digest(await readFile(path))).toBe(digest(before));
  });

  it('restores a rotated key while retaining a revoked historical key', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dkg-rotated-agent-'));
    dirs.push(dir);
    const wallet = ethers.Wallet.createRandom();
    const original = agentFromPrivateKey(wallet.privateKey, 'preserved-owner');
    const oldId = original.workspaceEncryptionKeys[0].encryptionKeyId;
    appendCustodialWorkspaceEncryptionKey(original);
    revokeCustodialWorkspaceEncryptionKey(original, oldId);
    const path = join(dir, 'agent-keystore.json');
    const before = JSON.stringify({
      [wallet.address.toLowerCase()]: {
        authToken: original.authToken,
        privateKey: wallet.privateKey,
        workspaceEncryptionKeys: original.workspaceEncryptionKeys,
        encryptionKeyAlgorithm: original.encryptionKeyAlgorithm,
        publicEncryptionKey: original.publicEncryptionKey,
        privateEncryptionKey: original.privateEncryptionKey,
        encryptionKeyProof: original.encryptionKeyProof,
      },
    });
    await writeFile(path, before);
    const agent = await coldAgent(wallet.privateKey, dir);

    await agent.autoRegisterDefaultAgent();

    const registered = (agent as any).localAgents.get(wallet.address);
    expect(registered.workspaceEncryptionKeys).toEqual(original.workspaceEncryptionKeys);
    expect(registered.authToken).toBe(original.authToken);
    expect(digest(await readFile(path))).toBe(digest(before));
  });

  it.each(['private encryption key', 'wallet proof'])(
    'rejects a structurally complete keystore with a mismatched %s before RDF writes',
    async (field) => {
      const dir = await mkdtemp(join(tmpdir(), 'dkg-tampered-agent-'));
      dirs.push(dir);
      const wallet = ethers.Wallet.createRandom();
      const original = agentFromPrivateKey(wallet.privateKey, 'preserved-owner');
      const other = agentFromPrivateKey(wallet.privateKey, 'other-key');
      const active = { ...original.workspaceEncryptionKeys[0] };
      if (field === 'private encryption key') {
        active.privateEncryptionKey = other.workspaceEncryptionKeys[0].privateEncryptionKey;
      } else {
        active.encryptionKeyProof = other.workspaceEncryptionKeys[0].encryptionKeyProof;
      }
      const path = join(dir, 'agent-keystore.json');
      const before = JSON.stringify({
        [wallet.address.toLowerCase()]: {
          authToken: original.authToken,
          privateKey: wallet.privateKey,
          workspaceEncryptionKeys: [active],
        },
      });
      await writeFile(path, before);
      const agent = await coldAgent(wallet.privateKey, dir);
      const persist = vi.spyOn(agent, 'persistAgentToStore');

      await expect(agent.autoRegisterDefaultAgent()).rejects.toThrow('keystore is invalid');
      expect(persist).not.toHaveBeenCalled();
      expect(digest(await readFile(path))).toBe(digest(before));
    },
  );

  it('refuses an unrelated wallet keystore before writing an agent record', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dkg-wrong-agent-'));
    dirs.push(dir);
    const operational = ethers.Wallet.createRandom();
    const other = ethers.Wallet.createRandom();
    const existing = agentFromPrivateKey(other.privateKey, 'other');
    const path = join(dir, 'agent-keystore.json');
    const before = JSON.stringify({
      [other.address.toLowerCase()]: {
        authToken: existing.authToken,
        privateKey: other.privateKey,
        workspaceEncryptionKeys: existing.workspaceEncryptionKeys,
      },
    });
    await writeFile(path, before);
    const agent = await coldAgent(operational.privateKey, dir);
    const persist = vi.spyOn(agent, 'persistAgentToStore');

    const refusal = await agent.autoRegisterDefaultAgent().then(() => undefined, (error: Error) => error);
    expect(refusal?.message).toContain(`does not match operational wallet: ${path} holds 1 agent entry `
      + `but none for the first operational wallet ${operational.address}`);
    expect(refusal?.message).toContain('Make the wallet the default agent was created from the first operational '
      + 'wallet again (for the dkg daemon, the first wallet in wallets.json in the same directory)');
    expect(refusal?.message).toContain('Do not delete the file');
    expect(persist).not.toHaveBeenCalled();
    expect(createHash('sha256').update(await readFile(path)).digest('hex'))
      .toBe(createHash('sha256').update(before).digest('hex'));
  });

  it('refuses a corrupt keystore before writing an agent record', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dkg-corrupt-agent-'));
    dirs.push(dir);
    await writeFile(join(dir, 'agent-keystore.json'), '{broken');
    const agent = await coldAgent(ethers.Wallet.createRandom().privateKey, dir);
    const persist = vi.spyOn(agent, 'persistAgentToStore');

    await expect(agent.autoRegisterDefaultAgent()).rejects.toThrow(
      `keystore: syntax failure at ${join(dir, 'agent-keystore.json')}: the file is not valid JSON`);
    await expect(agent.autoRegisterDefaultAgent()).rejects.toThrow('Repair it in place, keeping every entry');
    expect(persist).not.toHaveBeenCalled();
  });

  it('refuses a matching-address entry whose encryption key is not owned locally', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dkg-unowned-agent-'));
    dirs.push(dir);
    const wallet = ethers.Wallet.createRandom();
    const existing = agentFromPrivateKey(wallet.privateKey, 'preserved-owner');
    const path = join(dir, 'agent-keystore.json');
    const before = JSON.stringify({
      [wallet.address.toLowerCase()]: {
        authToken: existing.authToken,
        privateKey: wallet.privateKey,
        workspaceEncryptionKeys: existing.workspaceEncryptionKeys.map((key) => ({
          ...key,
          privateEncryptionKey: undefined,
        })),
      },
    });
    await writeFile(path, before);
    const agent = await coldAgent(wallet.privateKey, dir);
    const persist = vi.spyOn(agent, 'persistAgentToStore');

    const refusal = await agent.autoRegisterDefaultAgent().then(() => undefined, (error: Error) => error);
    expect(refusal?.message).toContain(`keystore is invalid: the entry for ${wallet.address} in ${path} has no active `
      + 'encryption key whose private half is in the file');
    expect(refusal?.message).toContain('Put the private half (privateEncryptionKey) of one of its active keys back '
      + 'into that entry');
    expect(refusal?.message).toContain('Do not delete the file');
    expect(persist).not.toHaveBeenCalled();
    expect(createHash('sha256').update(await readFile(path)).digest('hex'))
      .toBe(createHash('sha256').update(before).digest('hex'));
  });

  it('refuses a matching-address entry with a different signing key', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dkg-wrong-key-'));
    dirs.push(dir);
    const wallet = ethers.Wallet.createRandom();
    const other = ethers.Wallet.createRandom();
    const existing = agentFromPrivateKey(wallet.privateKey, 'preserved-owner');
    const path = join(dir, 'agent-keystore.json');
    const before = JSON.stringify({
      [wallet.address.toLowerCase()]: {
        authToken: existing.authToken,
        privateKey: other.privateKey,
        workspaceEncryptionKeys: existing.workspaceEncryptionKeys,
      },
    });
    await writeFile(path, before);
    const agent = await coldAgent(wallet.privateKey, dir);
    const persist = vi.spyOn(agent, 'persistAgentToStore');

    await expect(agent.autoRegisterDefaultAgent()).rejects.toThrow(
      `keystore is invalid: the entry for ${wallet.address} in ${path} fails its checks`);
    expect(persist).not.toHaveBeenCalled();
    expect(createHash('sha256').update(await readFile(path)).digest('hex'))
      .toBe(createHash('sha256').update(before).digest('hex'));
  });

  it.each(['empty token', 'duplicate key', 'wrong key id', 'partial revocation', 'forged revocation', 'inconsistent default', 'partial legacy'])(
    'refuses %s without replacing keys or publishing an identity', async defect => {
      const dir = await mkdtemp(join(tmpdir(), 'dkg-invalid-agent-'));
      dirs.push(dir);
      const wallet = ethers.Wallet.createRandom();
      const original = agentFromPrivateKey(wallet.privateKey, 'owner');
      if (defect === 'partial revocation' || defect === 'forged revocation') appendCustodialWorkspaceEncryptionKey(original);
      const entry: any = { authToken: original.authToken, privateKey: wallet.privateKey,
        workspaceEncryptionKeys: structuredClone(original.workspaceEncryptionKeys) };
      if (defect === 'empty token') entry.authToken = ' ';
      if (defect === 'duplicate key') entry.workspaceEncryptionKeys.push(structuredClone(entry.workspaceEncryptionKeys[0]));
      if (defect === 'wrong key id') entry.workspaceEncryptionKeys[0].encryptionKeyId += '-wrong';
      if (defect === 'partial revocation' || defect === 'forged revocation') {
        entry.workspaceEncryptionKeys[0].revokedAt = '2026-12-01T00:00:00.000Z';
        if (defect === 'forged revocation') entry.workspaceEncryptionKeys[0].revocationProof = original.encryptionKeyProof;
      }
      if (defect === 'inconsistent default') entry.publicEncryptionKey = 'different';
      if (defect === 'partial legacy') {
        delete entry.workspaceEncryptionKeys;
        entry.privateEncryptionKey = original.privateEncryptionKey;
      }
      const path = join(dir, 'agent-keystore.json');
      const before = JSON.stringify({ [wallet.address.toLowerCase()]: entry });
      await writeFile(path, before);
      const agent = await coldAgent(wallet.privateKey, dir);
      const persist = vi.spyOn(agent, 'persistAgentToStore');
      await expect(agent.autoRegisterDefaultAgent()).rejects.toThrow('keystore is invalid');
      expect(persist).not.toHaveBeenCalled();
      expect((agent as any).localAgents.size).toBe(0);
      expect(await readFile(path, 'utf8')).toBe(before);
    },
  );

  it('loads a checksum-address entry but refuses ambiguous case variants', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dkg-case-agent-'));
    dirs.push(dir);
    const wallet = ethers.Wallet.createRandom();
    const record = agentFromPrivateKey(wallet.privateKey, 'owner');
    const entry = { authToken: record.authToken, privateKey: wallet.privateKey,
      workspaceEncryptionKeys: record.workspaceEncryptionKeys };
    const path = join(dir, 'agent-keystore.json');
    const before = JSON.stringify({ [wallet.address]: entry });
    await writeFile(path, before);
    const agent = await coldAgent(wallet.privateKey, dir);
    await agent.autoRegisterDefaultAgent();
    expect((agent as any).localAgents.get(wallet.address).authToken).toBe(record.authToken);
    expect(await readFile(path, 'utf8')).toBe(before);
    await agent.store.close();
    agents.splice(agents.indexOf(agent), 1);

    const ambiguous = JSON.stringify({ [wallet.address.toLowerCase()]: entry, [wallet.address.toUpperCase()]: entry });
    await writeFile(path, ambiguous);
    const next = await coldAgent(wallet.privateKey, dir);
    const persist = vi.spyOn(next, 'persistAgentToStore');
    await expect(next.autoRegisterDefaultAgent()).rejects.toThrow('keystore: shape failure');
    expect(persist).not.toHaveBeenCalled();
    expect(await readFile(path, 'utf8')).toBe(ambiguous);
  });

  it('retains a legacy RDF token when migration fails and authenticates after retry and restart', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dkg-token-migration-'));
    dirs.push(dir);
    const wallet = ethers.Wallet.createRandom();
    const record = agentFromPrivateKey(wallet.privateKey, 'legacy-owner');
    const path = join(dir, 'agent-keystore.json');
    const agent = await coldAgent(wallet.privateKey, dir);
    const graph = DKGAgent.AGENT_SYSTEM_GRAPH;
    const subject = `did:dkg:agent:${wallet.address}`;
    const predicate = 'https://dkg.network/ontology#agentAuthToken';
    const plaintext = { subject, graph, predicate, object: `"${record.authToken}"` };
    const hashed = { subject, graph, predicate: `${predicate}Hash`, object: `"${digest(record.authToken)}"` };
    const present = (quad: typeof plaintext) => agent.store.query(
      `ASK { GRAPH <${graph}> { <${subject}> <${quad.predicate}> ${quad.object} } }`,
    );
    await agent.persistAgentToStore(record);
    await agent.store.delete([hashed]);
    await agent.store.insert([plaintext]);
    expect(await present(plaintext)).toMatchObject({ type: 'boolean', value: true });
    expect(await present(hashed)).toMatchObject({ type: 'boolean', value: false });

    failingReplaces.set(path, new Error('keystore replacement failed'));
    await agent.loadAgentsFromStore();
    expect(failingReplaces.has(path)).toBe(false);
    await expect(readFile(path)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await present(plaintext)).toMatchObject({ type: 'boolean', value: true });
    expect(await present(hashed)).toMatchObject({ type: 'boolean', value: false });
    expect(agent.resolveAgentByToken(record.authToken)).toBe(wallet.address);

    await agent.loadAgentsFromStore();
    expect((await agent.loadKeystore())[wallet.address.toLowerCase()]?.authToken).toBe(record.authToken);
    expect(await present(plaintext)).toMatchObject({ type: 'boolean', value: false });
    expect(await present(hashed)).toMatchObject({ type: 'boolean', value: true });
    await agent.store.close();
    agents.splice(agents.indexOf(agent), 1);
    const restarted = await coldAgent(wallet.privateKey, dir);
    await restarted.loadAgentsFromStore();
    expect(restarted.resolveAgentByToken(record.authToken)).toBe(wallet.address);
  });

  it('refuses unreadable preserved storage from load, ordinary save and cold recovery', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dkg-unreadable-agent-'));
    dirs.push(dir);
    await mkdir(join(dir, 'agent-keystore.json'));
    const wallet = ethers.Wallet.createRandom();
    const agent = await coldAgent(wallet.privateKey, dir);
    const persist = vi.spyOn(agent, 'persistAgentToStore');
    await expect(agent.loadKeystore()).rejects.toThrow('keystore: read failure');
    await expect(agent.saveToKeystore(agentFromPrivateKey(wallet.privateKey, 'owner'))).rejects.toThrow('keystore: read failure');
    await expect(agent.autoRegisterDefaultAgent()).rejects.toThrow('keystore: read failure');
    expect(persist).not.toHaveBeenCalled();
  });

  it('does not publish or activate a fresh identity if its durable credential save fails', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dkg-failed-save-agent-'));
    dirs.push(dir);
    const agent = await coldAgent(ethers.Wallet.createRandom().privateKey, dir);
    const persist = vi.spyOn(agent, 'persistAgentToStore');
    failingReplaces.set(join(dir, 'agent-keystore.json'), new Error('disk write failed'));
    await expect(agent.autoRegisterDefaultAgent()).rejects.toThrow('disk write failed');
    expect(persist).not.toHaveBeenCalled();
    expect((agent as any).localAgents.size).toBe(0);
    expect((agent as any).agentTokenIndex.size).toBe(0);
    // Neither a keystore nor its temp file is left behind.
    await expect(readFile(join(dir, 'agent-keystore.json'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await keystoreSiblings(dir)).toEqual([]);
  });

  it.each(['register', 'rotate', 'revoke'] as const)('%s refuses invalid or unwritable storage before changing RDF or active credentials', async operation => {
    const dir = await mkdtemp(join(tmpdir(), 'dkg-credential-mutation-'));
    dirs.push(dir);
    const agent = await coldAgent(ethers.Wallet.createRandom().privateKey, dir);
    const original = operation === 'register' ? undefined : await agent.registerAgent('writer');
    if (operation === 'revoke') await agent.rotateWorkspaceEncryptionKey(original!.agentAddress);
    const path = join(dir, 'agent-keystore.json');
    const saved = original ? await readFile(path, 'utf8') : '{}';
    const memory = JSON.stringify([...(agent as any).localAgents]);
    const tokenIndex = JSON.stringify([...(agent as any).agentTokenIndex]);
    const persist = vi.spyOn(agent, 'persistAgentToStore');
    const publish = vi.spyOn(agent, 'publishProfileAfterKeyChange');
    const mutate = () => operation === 'register' ? agent.registerAgent('writer')
      : operation === 'rotate' ? agent.rotateWorkspaceEncryptionKey(original!.agentAddress, { retireOld: true })
      : agent.revokeWorkspaceEncryptionKey(original!.agentAddress, original!.workspaceEncryptionKeys[0].encryptionKeyId);
    await writeFile(path, '{damaged');
    await expect(mutate()).rejects.toThrow('keystore: syntax failure');
    expect(JSON.stringify([...(agent as any).localAgents])).toBe(memory);
    expect(JSON.stringify([...(agent as any).agentTokenIndex])).toBe(tokenIndex);
    expect(await readFile(path, 'utf8')).toBe('{damaged');
    expect(persist).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();

    await writeFile(path, saved);
    failingReplaces.set(path, new Error('disk full'));
    await expect(mutate()).rejects.toThrow('disk full');
    expect(await keystoreSiblings(dir)).toEqual([]);
    expect(JSON.stringify([...(agent as any).localAgents])).toBe(memory);
    expect(JSON.stringify([...(agent as any).agentTokenIndex])).toBe(tokenIndex);
    expect(await readFile(path, 'utf8')).toBe(saved);
    expect(persist).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
    await expect(mutate()).resolves.toBeDefined();
    expect(persist).toHaveBeenCalledOnce();
  });

  it('keeps names unique across overlapping persistent registrations and preserves concurrent rotations', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dkg-concurrent-credential-'));
    dirs.push(dir);
    const agent = await coldAgent(ethers.Wallet.createRandom().privateKey, dir);
    const registrations = await Promise.allSettled([agent.registerAgent('writer'), agent.registerAgent('writer')]);
    expect(registrations.filter(r => r.status === 'fulfilled')).toHaveLength(1);
    expect(registrations.filter(r => r.status === 'rejected')).toHaveLength(1);
    const record = [...(agent as any).localAgents.values()][0] as any;
    await Promise.all([agent.rotateWorkspaceEncryptionKey(record.agentAddress), agent.rotateWorkspaceEncryptionKey(record.agentAddress)]);
    expect(record.workspaceEncryptionKeys).toHaveLength(3);
    const saved = JSON.parse(await readFile(join(dir, 'agent-keystore.json'), 'utf8'));
    expect(saved[record.agentAddress.toLowerCase()].workspaceEncryptionKeys).toEqual(record.workspaceEncryptionKeys);
  });

  it.each(['before RDF commit', 'after RDF commit'] as const)('retains saved rotation keys and revocations after a failure %s', async failure => {
    const dir = await mkdtemp(join(tmpdir(), 'dkg-rotation-rdf-failure-')); dirs.push(dir);
    const agent = await coldAgent(ethers.Wallet.createRandom().privateKey, dir);
    const record = await agent.registerAgent('writer');
    const originalKey = record.workspaceEncryptionKeys[0].encryptionKeyId;
    const persist = agent.persistAgentToStore.bind(agent);
    vi.spyOn(agent, 'persistAgentToStore').mockImplementationOnce(async candidate => {
      if (failure === 'after RDF commit') await persist(candidate);
      throw new Error('RDF acknowledgement lost');
    });
    await expect(agent.rotateWorkspaceEncryptionKey(record.agentAddress, { retireOld: true }))
      .rejects.toThrow('RDF acknowledgement lost');
    const path = join(dir, 'agent-keystore.json');
    const saved = JSON.parse(await readFile(path, 'utf8'))[record.agentAddress.toLowerCase()];
    const retainedKey = saved.workspaceEncryptionKeys.find((k: any) => k.encryptionKeyId !== originalKey);
    expect(retainedKey.privateEncryptionKey).toBeTruthy();
    expect(saved.workspaceEncryptionKeys.find((k: any) => k.encryptionKeyId === originalKey).revocationProof).toBeTruthy();
    await agent.rotateWorkspaceEncryptionKey(record.agentAddress);
    const after = JSON.parse(await readFile(path, 'utf8'))[record.agentAddress.toLowerCase()];
    expect(after.workspaceEncryptionKeys).toHaveLength(3);
    for (const key of saved.workspaceEncryptionKeys) expect(after.workspaceEncryptionKeys).toContainEqual(key);
    expect(record.workspaceEncryptionKeys).toEqual(after.workspaceEncryptionKeys);
    const advertised = await agent.store.query(`SELECT ?key WHERE { GRAPH ?g {
      <did:dkg:agent:${record.agentAddress}> <https://dkg.network/ontology#publicEncryptionKey> ?key } }`);
    expect(JSON.stringify(advertised)).toContain(retainedKey.publicEncryptionKey);
  });

  it.each(['before RDF commit', 'after RDF commit'] as const)('does not undo a saved revocation after a failure %s', async failure => {
    const dir = await mkdtemp(join(tmpdir(), 'dkg-revocation-rdf-failure-')); dirs.push(dir);
    const agent = await coldAgent(ethers.Wallet.createRandom().privateKey, dir);
    const record = await agent.registerAgent('writer');
    await agent.rotateWorkspaceEncryptionKey(record.agentAddress);
    const keyId = record.workspaceEncryptionKeys[0].encryptionKeyId;
    const persist = agent.persistAgentToStore.bind(agent);
    vi.spyOn(agent, 'persistAgentToStore').mockImplementationOnce(async candidate => {
      if (failure === 'after RDF commit') await persist(candidate);
      throw new Error('RDF acknowledgement lost');
    });
    await expect(agent.revokeWorkspaceEncryptionKey(record.agentAddress, keyId)).rejects.toThrow('RDF acknowledgement lost');
    const path = join(dir, 'agent-keystore.json');
    const saved = JSON.parse(await readFile(path, 'utf8'))[record.agentAddress.toLowerCase()];
    await agent.rotateWorkspaceEncryptionKey(record.agentAddress);
    const after = JSON.parse(await readFile(path, 'utf8'))[record.agentAddress.toLowerCase()];
    for (const key of saved.workspaceEncryptionKeys) expect(after.workspaceEncryptionKeys).toContainEqual(key);
    expect(record.workspaceEncryptionKeys.find(k => k.encryptionKeyId === keyId)?.revocationProof).toBeTruthy();
  });

  it.each([null, 42])('rejects a framework of %j without committing malformed metadata', async framework => {
    const dir = await mkdtemp(join(tmpdir(), 'dkg-registration-input-')); dirs.push(dir);
    const operational = ethers.Wallet.createRandom().privateKey;
    const agent = await coldAgent(operational, dir);
    await agent.autoRegisterDefaultAgent();
    const path = join(dir, 'agent-keystore.json');
    const before = await readFile(path);
    await expect(agent.registerAgent('writer', { framework: framework as unknown as string })).rejects.toThrow(/framework/);
    expect(await readFile(path)).toEqual(before);
    const valid = await agent.registerAgent('writer', { framework: 'example' });
    await agent.store.close(); agents.splice(agents.indexOf(agent), 1);
    const restarted = await coldAgent(operational, dir);
    await restarted.loadAgentsFromStore();
    await restarted.reconcileDefaultAgent();
    expect(restarted.resolveAgentByToken(valid.authToken)).toBe(valid.agentAddress);
  });

  it.each([
    { mode: 'custodial', rotate: false },
    { mode: 'self-sovereign', rotate: false },
    { mode: 'custodial', rotate: true },
  ])('recovers a $mode registration missing from RDF after restart (rotation $rotate)', async ({ mode, rotate }) => {
    const dir = await mkdtemp(join(tmpdir(), 'dkg-registration-replay-')); dirs.push(dir);
    const operational = ethers.Wallet.createRandom().privateKey;
    const agent = await coldAgent(operational, dir);
    const path = join(dir, 'agent-keystore.json');
    const publicKey = mode === 'self-sovereign' ? ethers.Wallet.createRandom().publicKey : undefined;
    vi.spyOn(agent, 'persistAgentToStore').mockRejectedValueOnce(new Error('RDF offline'));
    await expect(agent.registerAgent('writer', { publicKey, framework: 'example' })).rejects.toThrow('RDF offline');
    const [saved] = agent.listLocalAgents();
    const address = saved.agentAddress.toLowerCase();
    if (rotate) {
      vi.spyOn(agent, 'persistAgentToStore').mockRejectedValueOnce(new Error('rotation offline'));
      await expect(agent.rotateWorkspaceEncryptionKey(saved.agentAddress)).rejects.toThrow('rotation offline');
    }
    const entry = JSON.parse(await readFile(path, 'utf8'))[address];
    expect(entry.pendingRegistration).toMatchObject({ name: 'writer', mode, createdAt: saved.createdAt });
    if (rotate) expect(entry.workspaceEncryptionKeys).toHaveLength(2);
    await agent.store.close();
    agents.splice(agents.indexOf(agent), 1);

    const restarted = await coldAgent(operational, dir);
    const before = await readFile(path);
    vi.spyOn(restarted, 'persistAgentToStore').mockRejectedValueOnce(new Error('still offline'));
    await expect(restarted.loadAgentsFromStore()).rejects.toThrow('still offline');
    expect(await readFile(path)).toEqual(before);
    expect(restarted.listLocalAgents()).toEqual([]);
    vi.restoreAllMocks();
    await restarted.loadAgentsFromStore();
    await restarted.reconcileDefaultAgent();
    expect(restarted.listLocalAgents()).toMatchObject([{
      agentAddress: saved.agentAddress, authToken: saved.authToken, createdAt: saved.createdAt,
      name: 'writer', framework: 'example', mode,
    }]);
    expect(restarted.resolveAgentByToken(saved.authToken)).toBe(saved.agentAddress);
    const credentials = { ...entry };
    delete credentials.pendingRegistration;
    expect(JSON.parse(await readFile(path, 'utf8'))[address]).toEqual(credentials);
    const restored = (restarted as any).localAgents.get(saved.agentAddress);
    expect(restored.workspaceEncryptionKeys).toEqual(entry.workspaceEncryptionKeys ?? []);
    await expect(restarted.registerAgent('writer')).rejects.toThrow(/already/);
    const replay = vi.spyOn(restarted, 'persistAgentToStore');
    await restarted.loadAgentsFromStore();
    expect(replay).not.toHaveBeenCalled();
  });

  it('preserves valid credentials and tightens restored POSIX permissions', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dkg-registration-permissions-')); dirs.push(dir);
    const wallet = ethers.Wallet.createRandom();
    const agent = await coldAgent(wallet.privateKey, dir);
    await agent.autoRegisterDefaultAgent();
    const path = join(dir, 'agent-keystore.json');
    const before = await readFile(path);
    if (process.platform !== 'win32') await chmod(path, 0o644);
    await agent.store.close(); agents.splice(agents.indexOf(agent), 1);
    const restarted = await coldAgent(wallet.privateKey, dir);
    await restarted.autoRegisterDefaultAgent();
    expect(restarted.listLocalAgents()[0].agentAddress).toBe(wallet.address);
    if (process.platform !== 'win32') expect((await stat(path)).mode & 0o777).toBe(0o600);
    expect(await readFile(path)).toEqual(before);
  });

  it('retains the registered identity and name after an acknowledged-lost RDF write', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dkg-registration-rdf-failure-')); dirs.push(dir);
    const agent = await coldAgent(ethers.Wallet.createRandom().privateKey, dir);
    const persist = agent.persistAgentToStore.bind(agent);
    vi.spyOn(agent, 'persistAgentToStore').mockImplementationOnce(async candidate => {
      await persist(candidate); throw new Error('RDF acknowledgement lost');
    });
    await expect(agent.registerAgent('writer')).rejects.toThrow('RDF acknowledgement lost');
    await expect(agent.registerAgent('writer')).rejects.toThrow(/already/);
    const [record] = agent.listLocalAgents();
    expect(record.name).toBe('writer');
    expect(agent.resolveAgentByToken(record.authToken)).toBe(record.agentAddress);
    const saved = JSON.parse(await readFile(join(dir, 'agent-keystore.json'), 'utf8'));
    expect(saved[record.agentAddress.toLowerCase()].authToken).toBe(record.authToken);
  });

  it.each(['rotate', 'revoke'] as const)('%s releases the credential lock before profile publication', async operation => {
    const dir = await mkdtemp(join(tmpdir(), 'dkg-key-publication-lock-')); dirs.push(dir);
    const agent = await coldAgent(ethers.Wallet.createRandom().privateKey, dir);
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
      const entries = JSON.parse(await readFile(join(dir, 'agent-keystore.json'), 'utf8'));
      expect(entries[record.agentAddress.toLowerCase()].workspaceEncryptionKeys.at(-1).encryptionKeyId).toBe(rotated);
    } finally {
      release();
      await Promise.all([change, next]);
    }
  });

  it.each(['immediate restart', 'retry then restart'] as const)(
    'retains the rotation and revocation after a directory sync failure and %s', async recovery => {
      const dir = await mkdtemp(join(tmpdir(), 'dkg-rotation-sync-')); dirs.push(dir);
      const wallet = ethers.Wallet.createRandom();
      const agent = await coldAgent(wallet.privateKey, dir);
      await agent.autoRegisterDefaultAgent();
      const record = (agent as any).localAgents.get(wallet.address);
      const original = record.workspaceEncryptionKeys[0].encryptionKeyId;
      const path = join(dir, 'agent-keystore.json');
      const load = async () => JSON.parse(await readFile(path, 'utf8'))[wallet.address.toLowerCase()].workspaceEncryptionKeys;
      failingSyncs.add(dir);
      await expect(agent.rotateWorkspaceEncryptionKey(wallet.address, { retireOld: true }))
        .rejects.toThrow(/directory sync/i);
      const saved = await load();
      expect(saved).toHaveLength(2);
      expect(saved.find((k: any) => k.encryptionKeyId === original).revocationProof).toBeTruthy();
      expect(saved.find((k: any) => k.encryptionKeyId !== original).privateEncryptionKey).toBeTruthy();
      expect(record.workspaceEncryptionKeys).toEqual(saved);
      if (recovery === 'retry then restart') await agent.rotateWorkspaceEncryptionKey(wallet.address);
      const after = await load();
      expect(after).toHaveLength(recovery === 'immediate restart' ? 2 : 3);
      for (const key of saved) expect(after).toContainEqual(key);
      await agent.store.close();
      agents.splice(agents.indexOf(agent), 1);
      const restarted = await coldAgent(wallet.privateKey, dir);
      // On immediate restart RDF only knows the old key. Hydrate before resolving the default.
      await restarted.loadAgentsFromStore();
      expect((restarted as any).localAgents.get(wallet.address)?.workspaceEncryptionKeys).toEqual(after);
      await restarted.reconcileDefaultAgent();
      expect((restarted as any).localAgents.get(wallet.address).workspaceEncryptionKeys).toEqual(after);
      expect(await load()).toEqual(after);
    },
  );

  it('starts from the saved keystore after a save failed between its temp write and the rename', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dkg-interrupted-save-')); dirs.push(dir);
    const wallet = ethers.Wallet.createRandom();
    const agent = await coldAgent(wallet.privateKey, dir);
    await agent.autoRegisterDefaultAgent();
    const { authToken, workspaceEncryptionKeys } = (agent as any).localAgents.get(wallet.address);
    const owner = { authToken, workspaceEncryptionKeys: structuredClone(workspaceEncryptionKeys) };
    const path = join(dir, 'agent-keystore.json');
    const before = await readFile(path, 'utf8');

    failingReplaces.set(path, new Error('power lost before the rename'));
    await expect(agent.registerAgent('writer')).rejects.toThrow('power lost before the rename');
    expect(await readFile(path, 'utf8')).toBe(before);
    expect(await keystoreSiblings(dir)).toEqual([]);
    await agent.store.close();
    agents.splice(agents.indexOf(agent), 1);

    const restarted = await coldAgent(wallet.privateKey, dir);
    await restarted.autoRegisterDefaultAgent();
    const restored = (restarted as any).localAgents.get(wallet.address);
    expect(restored.authToken).toBe(owner.authToken);
    expect(restored.workspaceEncryptionKeys).toEqual(owner.workspaceEncryptionKeys);
    expect(await readFile(path, 'utf8')).toBe(before);
  });

  it('starts and saves again past a temp file left by an interrupted save', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dkg-leftover-temp-')); dirs.push(dir);
    const wallet = ethers.Wallet.createRandom();
    const original = agentFromPrivateKey(wallet.privateKey, 'preserved-owner');
    const address = wallet.address.toLowerCase();
    const path = join(dir, 'agent-keystore.json');
    const before = JSON.stringify({ [address]: {
      authToken: original.authToken, privateKey: wallet.privateKey,
      workspaceEncryptionKeys: original.workspaceEncryptionKeys,
    } }, null, 2);
    await writeFile(path, before);
    // A crash between creating a save's temp file and renaming it leaves the temp file behind, here torn.
    await writeFile(`${path}.${'0f'.repeat(12)}.tmp`, before.slice(0, before.length >> 1), { mode: 0o600 });
    const agent = await coldAgent(wallet.privateKey, dir);

    await agent.autoRegisterDefaultAgent();
    expect((agent as any).localAgents.get(wallet.address).authToken).toBe(original.authToken);
    expect(await readFile(path, 'utf8')).toBe(before);

    const writer = await agent.registerAgent('writer');
    const saved = JSON.parse(await readFile(path, 'utf8'));
    expect(Object.keys(saved).sort()).toEqual([address, writer.agentAddress.toLowerCase()].sort());
    expect(saved[address].authToken).toBe(original.authToken);
    expect(saved[writer.agentAddress.toLowerCase()].authToken).toBe(writer.authToken);
  });

  it('still creates an agent on genuinely fresh first boot', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dkg-new-agent-'));
    dirs.push(dir);
    const wallet = ethers.Wallet.createRandom();
    const agent = await coldAgent(wallet.privateKey, dir);

    await agent.autoRegisterDefaultAgent();
    const keystore = JSON.parse(await readFile(join(dir, 'agent-keystore.json'), 'utf8'));
    expect(keystore[wallet.address.toLowerCase()].authToken).toMatch(/^dkg_at_/);
    expect(keystore[wallet.address.toLowerCase()].workspaceEncryptionKeys).toHaveLength(1);
  });
});
