import { describe, it, expect, vi } from 'vitest';
import { Command } from 'commander';
import { registerPcaCommand } from '../src/commands/pca.js';
import { ApiClient } from '../src/api-client.js';
import type { RegisterAgentAdvisoryStatus } from '../src/pca-confirmation-wire.js';

// R9/R15 — the CLI renders the register-agent advisory into operator-facing
// text. Since R15 the client normalizes the wire response into
// `{ registered, advisory }`, so the command consumes that directly; these
// tests mock the normalized ApiClient result and assert stdout per advisory
// status. (The raw wire → normalized decode is covered by the decoder unit
// tests in pca-confirmation-wire.test.ts.)
async function runRegisterAgent(result: {
  registered: boolean;
  advisory: RegisterAgentAdvisoryStatus;
}): Promise<string> {
  const logs: string[] = [];
  const logSpy = vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => {
    logs.push(a.map(String).join(' '));
  });
  const connectSpy = vi.spyOn(ApiClient, 'connect').mockResolvedValue({
    registerPcaAgent: async () => ({
      accountId: '7',
      agent: '0x' + '1'.repeat(40),
      registered: result.registered,
      advisory: result.advisory,
      txHash: '0xreg',
      blockNumber: 9,
    }),
  } as any);
  try {
    const program = new Command();
    program.exitOverride(); // don't call process.exit on completion
    registerPcaCommand(program);
    await program.parseAsync(['node', 'dkg', 'pca', 'register-agent', '7', '0x' + '1'.repeat(40)]);
    return logs.join('\n');
  } finally {
    logSpy.mockRestore();
    connectSpy.mockRestore();
  }
}

describe('pca register-agent — advisory output rendering', () => {
  it('confirmed → "confirmed on-chain", registered:true', async () => {
    const out = await runRegisterAgent({ registered: true, advisory: 'confirmed' });
    expect(out).toMatch(/registered: true/);
    expect(out).toMatch(/verified:\s+confirmed on-chain/);
  });

  // not_observed / inconclusive both render as operator-facing "pending …" text
  // but stay distinct in the model (the canonical outcome is preserved).
  it('not_observed → "pending" (follower-RPC lag)', async () => {
    const out = await runRegisterAgent({ registered: true, advisory: 'not_observed' });
    expect(out).toMatch(/registered: true/);
    expect(out).toMatch(/verified:\s+pending.*follower-RPC lag/);
  });

  it('inconclusive → "pending" (read failed)', async () => {
    const out = await runRegisterAgent({ registered: true, advisory: 'inconclusive' });
    expect(out).toMatch(/registered: true/);
    expect(out).toMatch(/verified:\s+pending.*inconclusive/);
  });

  it('unsupported → "not verifiable on this adapter"', async () => {
    const out = await runRegisterAgent({ registered: true, advisory: 'unsupported' });
    expect(out).toMatch(/verified:\s+not verifiable on this adapter/);
  });

  // R14/R15 — a legacy-unverified result surfaces `registered` as-is and must
  // NOT be rendered as a successful registration.
  it('legacy-unverified → "unverifiable", registered:false (not reported as success)', async () => {
    const out = await runRegisterAgent({ registered: false, advisory: 'legacy-unverified' });
    expect(out).toMatch(/registered: false/);
    expect(out).toMatch(/verified:\s+unverifiable/);
    expect(out).not.toMatch(/registered: true/);
  });
});

describe('pca primary node commands', () => {
  function setup() {
    const program = new Command().exitOverride();
    registerPcaCommand(program);
    const client = new ApiClient('http://127.0.0.1:1');
    const connect = vi.spyOn(ApiClient, 'connect').mockResolvedValue(client);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(process, 'exit').mockImplementation(code => { throw new Error(`exit ${code}`); });
    const run = (...args: string[]) => program.parseAsync(['node', 'dkg', 'pca', ...args]);
    return { client, connect, log, error, run };
  }

  it('sends the exact uint72 ID and reports the transaction receipt', async () => {
    const { client, log, run } = setup();
    try {
      const node = ((1n << 72n) - 1n).toString();
      const post = vi.spyOn(client as any, 'post').mockResolvedValue({
        accountId: '7', primaryNode: node, txHash: '0x123', blockNumber: 42,
      });
      await run('set-primary-node', '7', node);
      expect(post).toHaveBeenCalledExactlyOnceWith('/api/pca/7/primary-node', { node });
      expect(log).toHaveBeenCalledWith(`PCA 7 primary node changed to ${node}.`);
      expect(log).toHaveBeenCalledWith('Transaction 0x123 in block 42');
    } finally {
      vi.restoreAllMocks();
    }
  });

  it.each([['0', '7'], ['1', '0'], ['7', '1.5'], ['7', (1n << 72n).toString()]])(
    'rejects invalid PCA or node IDs %s and %s before connecting', async (id, node) => {
      const { connect, error, run } = setup();
      try {
        await expect(run('set-primary-node', id, node)).rejects.toThrow('exit 1');
        expect(error).toHaveBeenCalledWith(expect.stringContaining('uint72'));
        expect(connect).not.toHaveBeenCalled();
      } finally {
        vi.restoreAllMocks();
      }
    },
  );

  it('exits on an ownership refusal without announcing a change', async () => {
    const { client, error, log, run } = setup();
    try {
      vi.spyOn(client, 'setPcaPrimaryNode').mockRejectedValue(new Error('NotAccountOwner'));
      await expect(run('set-primary-node', '7', '42')).rejects.toThrow('exit 1');
      expect(error).toHaveBeenCalledWith(expect.stringContaining('NotAccountOwner'));
      expect(log).not.toHaveBeenCalled();
    } finally {
      vi.restoreAllMocks();
    }
  });

  it.each([true, false])('requests extended info and displays the selected node (probe %s)', async probe => {
    const { client, log, run } = setup();
    try {
      const get = vi.spyOn(client as any, 'get').mockResolvedValue({ accountId: '7', primaryNode: '42', discountBps: 10 });
      const key = '0x' + '1'.repeat(40);
      await run('info', '7', ...(probe ? ['--probe-key', key] : []));
      expect(get).toHaveBeenCalledExactlyOnceWith(`/api/pca/7?extended=1${probe ? '&key=' + key : ''}`);
      expect(log).toHaveBeenCalledWith(expect.stringMatching(/primaryNode:\s+42$/));
    } finally {
      vi.restoreAllMocks();
    }
  });
});
