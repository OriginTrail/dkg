import { strict as assert } from 'node:assert';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { MockChainAdapter, type ChainEvent, type EventFilter } from '@origintrail-official/dkg-chain';
import { OxigraphStore } from '@origintrail-official/dkg-storage';
import { DKGAgent } from '../../src/dkg-agent.js';

const dataDir = process.argv[2]!;
const noChain = process.argv[3] === 'none';
class BackfillChain extends MockChainAdapter {
  async getBlockNumber() { return 20_000_000; }
  // Over 2,000 pages, and the poller reads them without a pause. Each one takes
  // time, as a real one does, so the backfill is still running at the stop below.
  override async *listenForEvents(filter: EventFilter): AsyncIterable<ChainEvent> {
    await new Promise(resolve => setTimeout(resolve, 5));
    yield* super.listenForEvents(filter);
  }
}
// Two normal startups consume the same protected journal. No process.exit,
// unref, or private timer cleanup: leaked background work prevents natural exit.
for (let restart = 0; restart < 2; restart++) {
  const agent = await DKGAgent.create({ name: `PendingPublishShutdown-${restart}`, nodeRole: 'edge',
    listenHost: '127.0.0.1', listenPort: 0, chainAdapter: noChain ? new MockChainAdapter('none') : new BackfillChain('mock:31337'),
    store: new OxigraphStore(), randomSamplingUseWorkerThread: false, dataDir });
  await agent.start();
  // Let startup reconciliation and journal writes settle. No-chain runs keep
  // an ordinary hour-long expiry armed until public shutdown cancels it.
  await new Promise(resolve => setTimeout(resolve, 100));
  const before = JSON.parse(await readFile(join(dataDir, 'pending-publishes.json'), 'utf8'));
  assert.equal(before.length, 1);
  assert.equal(before[0].awaitingConfirmationRecovery === true, !noChain);
  await agent.stop();
  const after = JSON.parse(await readFile(join(dataDir, 'pending-publishes.json'), 'utf8'));
  assert.deepEqual(after, before);
  console.log(`stopped-${noChain ? 'no-chain' : 'recovery'}-${restart}`);
}
