import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { publishViaCli, KaPublishCommandError } from './harness.js';

const node = { home: '/node1', apiPort: 9201 };
const address = '0x' + '22'.repeat(20);
const signature = { r: '0x' + '33'.repeat(32), vs: '0x' + '44'.repeat(32) };
const signed = JSON.stringify({ address, reservedKaId: '42', signature });
const authorDigest = '0x' + '77'.repeat(32);
const ok = JSON.stringify({ status: 'Confirmed', kaId: '42' });

it.each(['create', 'publish'])('preserves the failed %s command and skips subsequent steps', async step => {
  const failed = { code: 2, stdout: 'Status: declined', stderr: 'refused' };
  const calls = mockCli(failed.stdout, step);
  const attempt = publishViaCli(node, 'cg', 'file');
  await expect(attempt).rejects.toBeInstanceOf(KaPublishCommandError);
  await expect(attempt).rejects.toMatchObject({ step, ...failed });
  expect(calls.map(args => args[1])).toEqual(step === 'create' ? ['create'] : ['create', 'publish']);
});

vi.mock('node:child_process', async importOriginal => ({
  ...await importOriginal<typeof import('node:child_process')>(), spawn: vi.fn(),
}));

function mockCli(stdout: string, fail?: string) {
  const calls: string[][] = [];
  vi.mocked(spawn).mockClear().mockImplementation((_cmd, args) => {
    const argv = Array.isArray(args) ? args.slice(1) : [];
    calls.push(argv);
    const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter() });
    queueMicrotask(() => {
      const failed = argv[1] === fail;
      if (failed || argv[1] === 'publish') child.stdout.emit('data', stdout);
      else child.stdout.emit('data', JSON.stringify({ authorDigest, shareOperationId: 'op-1' }));
      if (failed) child.stderr.emit('data', 'refused');
      child.emit('close', failed ? 2 : 0);
    });
    return child as ReturnType<typeof spawn>;
  });
  return calls;
}

it.each([
  ['declined', '42'], ['failed', '42'], ['confirmed', undefined], ['confirmed', '0'],
  ['confirmed', '-2'], ['confirmed', '2e3'], ['confirmed', 1.5], ['confirmed', Number.MAX_SAFE_INTEGER + 1],
] as const)('rejects a zero-exit publish with %s and id %s', async (status, kaId) => {
  mockCli(`Status: confirmed\nKA ID: 99\n${JSON.stringify({ status, kaId })}`);
  await expect(publishViaCli(node, 'cg', 'file')).rejects.toThrow(/ka publish/);
});

it.each(['Confirmed', 'finalized', 'tentative'])('reads the last JSON result for %s', async status => {
  const kaId = '90071992547409931234';
  const raw = `Status: declined\nKA ID: 42\n${JSON.stringify({ status, kaId, txHash: '0xaabb' }, null, 2)}\n`;
  mockCli(raw);
  await expect(publishViaCli(node, 'cg', 'file')).resolves.toEqual({
    status: status.toLowerCase(), kaId: BigInt(kaId), txHash: '0xaabb', raw,
  });
});

it('kills a hung create without exposing its attestation or starting publication', async () => {
  const kill = vi.fn();
  const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), kill });
  vi.mocked(spawn).mockClear().mockReturnValueOnce(child as unknown as ReturnType<typeof spawn>);
  const error = await publishViaCli(node, 'cg', 'fixture.nq', { preSignedAuthorAttestation: signed, timeoutMs: 10 })
    .catch((cause: unknown) => cause);
  expect(String(error)).toContain('timeout after 10ms');
  expect(String(error)).not.toContain(signature.r);
  expect(String(error)).not.toContain(address);
  expect(kill).toHaveBeenCalledWith('SIGKILL');
  expect(spawn).toHaveBeenCalledTimes(1);
});

it.each([undefined, 120_000, 240_000])('retains node, scope and timeout %s on both commands', async timeoutMs => {
  const calls = mockCli(ok);
  const extra = ['--sub-graph-name', 'notes'];
  const target = timeoutMs ? { home: '/node2', apiPort: 9202 } : node;
  const timer = vi.spyOn(globalThis, 'setTimeout');
  try {
    await publishViaCli(target, 'cg', 'fixture.nq', {
      kaName: 'asset', subGraphName: 'notes', timeoutMs,
      preSignedAuthorAttestation: signed, publishEpochs: 3, publisherNodeIdentityId: 0n,
    });
    expect(timer.mock.calls.map(call => call[1])).toEqual([timeoutMs ?? 60_000, timeoutMs ?? 60_000]);
  } finally { timer.mockRestore(); }
  expect(calls).toEqual([
    ['ka', 'create', 'asset', '--context-graph-id', 'cg', '--input-file', 'fixture.nq', '--share', ...extra, '--json', '--pre-signed-author-attestation', signed],
    ['ka', 'publish', 'asset', '--context-graph-id', 'cg', ...extra, '--selected-author-agent-address', address, '--publish-epochs', '3', '--publisher-node-identity-id', '0', '--expected-author-digest', authorDigest, '--expected-share-operation-id', 'op-1', '--json'],
  ]);
  for (const call of vi.mocked(spawn).mock.calls) {
    expect(call[2]).toMatchObject({ env: { DKG_HOME: target.home, DKG_API_PORT: String(target.apiPort) } });
  }
});

it.each(['', '   ', 'null', ' null ', 'false', '[]', '{}', '{"address":"bad"}'])('rejects explicit attestation %j before staging', async preSignedAuthorAttestation => {
  const calls = mockCli(ok);
  await expect(publishViaCli(node, 'cg', 'file', { preSignedAuthorAttestation })).rejects.toThrow(/attestation/);
  expect(calls).toEqual([]);
});

it.each([
  { reservedKaId: (1n << 256n).toString(), signature },
  { reservedKaId: 1.5, signature },
  { reservedKaId: '42', signature: { ...signature, vs: '0x00' } },
])('rejects malformed reservations and signatures before create', async fields => {
  const calls = mockCli(ok);
  await expect(publishViaCli(node, 'cg', 'file', { preSignedAuthorAttestation: JSON.stringify({ address, ...fields }) }))
    .rejects.toThrow(/attestation/);
  expect(calls).toEqual([]);
});

it.each(['json', 'yaml'])('checks the supplied %s attestation file before staging', async extension => {
  const dir = mkdtempSync(join(tmpdir(), 'devnet-publish-'));
  try {
    const file = join(dir, `signed.${extension}`);
    const calls = mockCli(ok);
    writeFileSync(file, 'null');
    const publish = () => publishViaCli(node, 'cg', 'file', { preSignedAuthorAttestation: file });
    await expect(publish()).rejects.toThrow(/attestation/);
    expect(calls).toEqual([]);
    writeFileSync(file, extension === 'json' ? signed
      : `address: "${address}"\nreservedKaId: "42"\nsignature: ${JSON.stringify(signature)}`);
    await publish();
    expect(calls[0]!.slice(-2)).toEqual(['--pre-signed-author-attestation', signed]);
    expect(calls[1]).toContain(address);
    expect(calls[1]).not.toContain(file);
    for (const args of calls) expect(args).not.toContain('--sub-graph-name');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it('keeps a unique generated name across each create and publish pair without author flags', async () => {
  const calls = mockCli(ok);
  await Promise.all([1, 2].map(() => publishViaCli(node, 'cg', 'file', { publisherNodeIdentityId: 7n })));
  const names = calls.filter(args => args[1] === 'create').map(args => args[2]);
  expect(new Set(names).size).toBe(2);
  expect(calls.filter(args => args[1] === 'publish')).toEqual(names.map(name => [
    'ka', 'publish', name, '--context-graph-id', 'cg', '--publisher-node-identity-id', '7', '--json',
  ]));
  expect(calls.flat()).not.toContain('--pre-signed-author-attestation');
});

it('rejects a successful response for another reservation', async () => {
  mockCli(JSON.stringify({ status: 'confirmed', kaId: '43' }));
  await expect(publishViaCli(node, 'cg', 'file', { preSignedAuthorAttestation: signed }))
    .rejects.toThrow(/different KA/);
});

it.each(['', '  '])('refuses empty subgraph %j before either command', async subGraphName => {
  const calls = mockCli('');
  await expect(publishViaCli({ home: '.', apiPort: 9200 }, 'cg', 'fixture.nq', { subGraphName }))
    .rejects.toThrow(/Empty subgraph/);
  expect(calls).toEqual([]);
});

it.each(['--sub-graph-name', '--sub-graph', '--context-graph-id', '--context-graph', '-c'])(
  'rejects a second graph scope via %s before staging either command', async flag => {
    for (const extraArgs of [[flag, 'other'], [flag + '=other']]) {
      const calls = mockCli('');
      for (const key of ['extraArgs', 'createArgs', 'publishArgs']) {
        const obsolete = { subGraphName: 'notes', [key]: extraArgs };
        await expect(publishViaCli(node, 'cg', 'file', obsolete)).rejects.toThrow(/scope/);
      }
      expect(calls).toEqual([]);
    }
  },
);
