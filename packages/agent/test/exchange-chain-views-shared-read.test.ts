/** Assets of one exchange that arrive at the same moment share one read of the chain. */
import { expect, it } from 'vitest';
import type { ChainAdapter, KnowledgeAssetChainViews } from '@origintrail-official/dkg-chain';
import { packKnowledgeAssetIdFromIdentity } from '../src/ka-identity.js';
import { createExchangeChainViews } from '../src/sync/requester/exchange-chain-views.js';

const AUTHOR = '0x1111111111111111111111111111111111111111';
const kaIdOf = (kaNumber: number) => packKnowledgeAssetIdFromIdentity({ agentAddress: AUTHOR, kaNumber });

it('two assets at the same moment make one read, and an update meanwhile is not lost', async () => {
  let version = 1n;
  const answers: (() => void)[] = [];
  const chain = {
    chainId: 'evm:1',
    readKnowledgeAssetChainViews: (kaIds: readonly bigint[]) => {
      const rootCount = version;
      return new Promise<ReadonlyMap<bigint, KnowledgeAssetChainViews>>((resolve) => {
        answers.push(() => resolve(new Map(kaIds.map((kaId) => (
          [kaId, { latestRoot: new Uint8Array(32), rootCount, boundContextGraphId: 1n }])))));
      });
    },
  } as unknown as ChainAdapter;
  const views = createExchangeChainViews(chain, [1, 2, 3].map((n) => `did:dkg:evm:1/${AUTHOR}/${n}`))!;

  const first = views.viewsFor(kaIdOf(1));
  const second = views.viewsFor(kaIdOf(2));
  await new Promise((resolve) => { setTimeout(resolve, 0); });
  const reads = answers.length;
  answers[0]!();
  expect((await first)?.rootCount).toBe(1n);
  // The third asset gets a new version. An answer from before must not come back for it.
  version = 2n;
  views.forget(kaIdOf(3));
  answers[1]?.();
  expect((await second)?.rootCount).toBe(1n);
  expect((await views.viewsFor(kaIdOf(3)))?.rootCount).not.toBe(1n);
  expect(reads).toBe(1);
});
