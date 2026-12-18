import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { expect, it, vi } from 'vitest';
import { publishViaCli, expectPublishSuccess, parsePublishResult, KaPublishCommandError, runKaPublishLifecycle } from './harness.js';

it('parses unsuccessful output without asserting and retains explicit positive gates', () => {
  const failed = parsePublishResult('Status: FAILED\nKA ID: 42');
  expect(failed.status).toBe('failed');
  expect(() => expectPublishSuccess(failed)).toThrow();
  for (const id of ['', 'KA ID: 0']) {
    expect(() => expectPublishSuccess(parsePublishResult('Status: confirmed\n' + id))).toThrow();
  }
  const good = parsePublishResult('Status: Finalized\nKC ID: 12\nTx hash: 0xabc');
  expect(expectPublishSuccess(good)).toMatchObject({ kaId: 12n, txHash: '0xabc', status: 'finalized' });
});

const opts = { kaName: 'asset', contextGraphId: 'cg', inputFile: 'fixture.nq' };
it('leaves zero-exit declines to the caller’s status check', async () => {
  const result = await runKaPublishLifecycle(async args => ({
    code: 0, stdout: args[1] === 'publish' ? 'Status: declined\nKA ID: 42' : '', stderr: '',
  }), opts);
  expect(result).toMatchObject({ status: 'declined', kaId: 42n });
  expect(() => expectPublishSuccess(result)).toThrow();
});

it.each(['create', 'publish'])('preserves the failed %s command and skips subsequent steps', async step => {
  const failed = { code: 2, stdout: 'Status: declined\nKA ID: 42', stderr: 'refused' };
  const calls: string[] = [];
  const attempt = runKaPublishLifecycle(async args => {
    calls.push(args[1]!);
    return args[1] === step ? failed : { code: 0, stdout: '', stderr: '' };
  }, opts);
  await expect(attempt).rejects.toBeInstanceOf(KaPublishCommandError);
  await expect(attempt).rejects.toMatchObject({ step, ...failed });
  expect(calls).toEqual(step === 'create' ? ['create'] : ['create', 'publish']);
});

vi.mock('node:child_process', async importOriginal => ({
  ...await importOriginal<typeof import('node:child_process')>(), spawn: vi.fn(),
}));

function mockCli(stdout: string) {
  const calls: string[][] = [];
  vi.mocked(spawn).mockImplementation((_cmd, args) => {
    const argv = Array.isArray(args) ? args.slice(1) : [];
    calls.push(argv);
    const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter() });
    queueMicrotask(() => {
      if (argv[1] === 'publish') child.stdout.emit('data', stdout);
      child.emit('close', 0);
    });
    return child as ReturnType<typeof spawn>;
  });
  return calls;
}

it.each([
  ['declined', 'KA ID: 42', false], ['failed', 'KA ID: 42', false],
  ['confirmed', '', false], ['confirmed', 'KA ID: 0', false],
  ['confirmed', 'KA ID: 42', true], ['tentative', 'KA ID: 42', true], ['finalized', 'KA ID: 42', true],
] as const)('publishViaCli checks zero-exit %s %s', async (status, id, succeeds) => {
  const kaName = succeeds ? 'Status: failed KA ID: 99' : 'Status: confirmed KA ID: 99';
  const calls = mockCli(`Knowledge asset VM publish complete:
  Name:    ${kaName}
  ${id}
  Tx hash: 0xaabb
  Status:  ${status}
`);
  const result = publishViaCli({ home: '.', apiPort: 9200 }, 'cg', 'fixture.nq', { kaName });
  if (succeeds) await expect(result).resolves.toMatchObject({ status, kaId: 42n, txHash: '0xaabb' });
  else await expect(result).rejects.toThrow(/ka publish/);
  expect(calls.map(args => args[1])).toEqual(['create', 'publish']);
});

it.each([undefined, 120_000])('retains subgraph arguments and caller timeout %s on both steps', async timeoutMs => {
  const calls = mockCli('  Status: confirmed\n  KA ID: 42');
  const extra = ['--sub-graph-name', 'notes'];
  const timer = vi.spyOn(globalThis, 'setTimeout');
  try {
    await publishViaCli({ home: '.', apiPort: 9200 }, 'cg', 'fixture.nq', {
      kaName: 'asset', subGraphName: 'notes', timeoutMs,
      preSignedAuthorAttestation: 'signed', publishEpochs: 3, publisherNodeIdentityId: 0n,
    });
    expect(timer.mock.calls.map(call => call[1])).toEqual([timeoutMs ?? 60_000, timeoutMs ?? 60_000]);
  } finally { timer.mockRestore(); }
  expect(calls).toEqual([
    ['ka', 'create', 'asset', '--context-graph-id', 'cg', '--input-file', 'fixture.nq', '--share', ...extra, '--pre-signed-author-attestation', 'signed'],
    ['ka', 'publish', 'asset', '--context-graph-id', 'cg', ...extra, '--publish-epochs', '3', '--publisher-node-identity-id', '0'],
  ]);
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
      const cli = vi.fn();
      const obsolete = { subGraphName: 'notes', extraArgs };
      const creation = { ...opts, createArgs: extraArgs };
      const publication = { ...opts, publishArgs: extraArgs };
      const calls = mockCli('');
      await expect(publishViaCli({ home: '.', apiPort: 9200 }, 'cg', 'file', obsolete)).rejects.toThrow(/scope/);
      expect(calls).toEqual([]);
      await expect(runKaPublishLifecycle(cli, creation)).rejects.toThrow(/scope/);
      await expect(runKaPublishLifecycle(cli, publication)).rejects.toThrow(/scope/);
      expect(cli).not.toHaveBeenCalled();
    }
  },
);

it.each([undefined, 'notes'])('uses one lifecycle scope %s without dropping unrelated flags', async subGraphName => {
  const calls: string[][] = [];
  await runKaPublishLifecycle(async args => {
    calls.push(args);
    return { code: 0, stdout: 'Status: declined', stderr: '' };
  }, { ...opts, subGraphName, publishEpochs: 3, publisherNodeIdentityId: 0n, preSignedAuthorAttestation: '-commitment.json' });
  const scope = subGraphName ? ['--sub-graph-name', subGraphName] : [];
  expect(calls[0]).toEqual(['ka', 'create', opts.kaName, '--context-graph-id', opts.contextGraphId,
    '--input-file', opts.inputFile, '--share', ...scope, '--pre-signed-author-attestation', '-commitment.json']);
  expect(calls[1]).toEqual(['ka', 'publish', opts.kaName, '--context-graph-id', opts.contextGraphId,
    ...scope, '--publish-epochs', '3', '--publisher-node-identity-id', '0']);
});
