import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { expect, it, vi } from 'vitest';
import { publishViaCli, expectPublishSuccess, parsePublishResult, KaPublishCommandError, runKaPublishLifecycle } from './harness.js';

it('parses unsuccessful output without asserting and retains explicit positive gates', () => {
  const failed = parsePublishResult('Status: FAILED KA ID: 42');
  expect(failed.status).toBe('failed');
  expect(() => expectPublishSuccess(failed)).toThrow();
  for (const id of ['', 'KA ID: 0']) {
    expect(() => expectPublishSuccess(parsePublishResult('Status: confirmed ' + id))).toThrow();
  }
  const good = parsePublishResult('Status: Finalized KC ID: 12 Tx hash: 0xabc');
  expect(expectPublishSuccess(good)).toMatchObject({ kaId: 12n, txHash: '0xabc', status: 'finalized' });
});

const opts = { kaName: 'asset', contextGraphId: 'cg', inputFile: 'fixture.nq' };
it('leaves zero-exit declines to the caller’s status check', async () => {
  const result = await runKaPublishLifecycle(async args => ({
    code: 0, stdout: args[1] === 'publish' ? 'Status: declined KA ID: 42' : '', stderr: '',
  }), opts);
  expect(result).toMatchObject({ status: 'declined', kaId: 42n });
  expect(() => expectPublishSuccess(result)).toThrow();
});

it.each(['create', 'publish'])('preserves the failed %s command and skips subsequent steps', async step => {
  const failed = { code: 2, stdout: 'Status: declined KA ID: 42', stderr: 'refused' };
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

it.each([
  ['declined', 'KA ID: 42', false], ['confirmed', '', false], ['confirmed', 'KA ID: 0', false],
  ['confirmed', 'KA ID: 42', true], ['tentative', 'KA ID: 42', true], ['finalized', 'KA ID: 42', true],
] as const)('publishViaCli checks zero-exit %s %s', async (status, id, succeeds) => {
  const calls: string[] = [];
  vi.mocked(spawn).mockImplementation((_cmd, args) => {
    const command = Array.isArray(args) ? args[2] : undefined;
    calls.push(command);
    const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter() });
    queueMicrotask(() => {
      if (command === 'publish') child.stdout.emit('data', `Status: ${status} ${id}`);
      child.emit('close', 0);
    });
    return child as ReturnType<typeof spawn>;
  });
  const result = publishViaCli({ home: '.', apiPort: 9200 }, 'cg', 'fixture.nq');
  if (succeeds) await expect(result).resolves.toMatchObject({ status, kaId: 42n });
  else await expect(result).rejects.toThrow(/ka publish/);
  expect(calls).toEqual(['create', 'publish']);
});

it.each([undefined, 120_000])('retains subgraph arguments and caller timeout %s on both steps', async timeoutMs => {
  const cli = vi.fn(async (_node: { home: string; apiPort: number }, _args: string[], _timeout?: number) => ({ code: 0, stdout: 'Status: confirmed KA ID: 42', stderr: '' }));
  const extra = ['--sub-graph-name', 'notes'];
  const node = { home: '.', apiPort: 9200 };
  await expect(publishViaCli(node, 'cg', 'fixture.nq', {
    kaName: 'asset', subGraphName: 'notes', timeoutMs,
    preSignedAuthorAttestation: 'signed', publishEpochs: 3, publisherNodeIdentityId: 0n,
  }, cli))
    .resolves.toMatchObject({ kaId: 42n });
  expect(cli.mock.calls).toEqual([
    [node, ['ka', 'create', 'asset', '--context-graph-id', 'cg', '--input-file', 'fixture.nq', '--share', ...extra, '--pre-signed-author-attestation', 'signed'], timeoutMs],
    [node, ['ka', 'publish', 'asset', '--context-graph-id', 'cg', ...extra, '--publish-epochs', '3', '--publisher-node-identity-id', '0'], timeoutMs],
  ]);
});

it.each(['--sub-graph-name', '--sub-graph', '--context-graph-id', '--context-graph', '-c'])(
  'rejects a second graph scope via %s before staging either command', async flag => {
    for (const extraArgs of [[flag, 'other'], [flag + '=other']]) {
      const cli = vi.fn();
      const obsolete = { subGraphName: 'notes', extraArgs };
      const creation = { ...opts, createArgs: extraArgs };
      const publication = { ...opts, publishArgs: extraArgs };
      await expect(publishViaCli({ home: '.', apiPort: 9200 }, 'cg', 'file', obsolete, cli)).rejects.toThrow(/scope/);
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
