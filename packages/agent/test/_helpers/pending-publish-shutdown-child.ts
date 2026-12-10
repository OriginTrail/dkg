import { strict as assert } from 'node:assert';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { MockChainAdapter } from '@origintrail-official/dkg-chain';
import { OxigraphStore } from '@origintrail-official/dkg-storage';
import { DKGAgent } from '../../src/dkg-agent.js';

const dataDir = process.argv[2]!;
class BackfillChain extends MockChainAdapter {
  async getBlockNumber() { return 20_000_000; }
}
// Two normal startups consume the same protected journal. No process.exit,
// unref, or private timer cleanup: leaked background work prevents natural exit.
for (let restart = 0; restart < 2; restart++) {
  const agent = await DKGAgent.create({ name: `PendingPublishShutdown-${restart}`, nodeRole: 'edge',
    listenHost: '127.0.0.1', listenPort: 0, chainAdapter: new BackfillChain('mock:31337'),
    store: new OxigraphStore(), randomSamplingUseWorkerThread: false, dataDir });
  await agent.start();
  // Let startup reconciliation and journal writes settle. The overdue entry
  // stays protected without a recurring expiry timer.
  await new Promise(resolve => setTimeout(resolve, 100));
  const before = JSON.parse(await readFile(join(dataDir, 'pending-publishes.json'), 'utf8'));
  assert.equal(before.length, 1);
  assert.equal(before[0].awaitingConfirmationRecovery, true);
  await agent.stop();
  const after = JSON.parse(await readFile(join(dataDir, 'pending-publishes.json'), 'utf8'));
  assert.deepEqual(after, before);
  console.log(`stopped-recovery-${restart}`);
}
