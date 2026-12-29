// SPDX-License-Identifier: Apache-2.0
/** The timer and whoever replaces the content ask the chain about one transaction, and the older answer comes last. */
import type { PublishTransactionResolution } from '@origintrail-official/dkg-chain';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { hasOpenPublish, settleBeforeReplacing, settleUnconfirmedPublishes } from '../src/late-publish-record.js';
import { MINUTE, latePublishFixture, txHash } from './_helpers/late-publish.js';
import { timerTurn } from './_helpers/timer-turn.js';

describe('an answer of the chain that comes after a newer one', () => {
  const late = latePublishFixture();
  const { later, records, timedOutPublish, expectRecorded } = late;
  let { chain } = late;
  beforeEach(() => { ({ chain } = late); });

  /** The next question waits, and is told later that no node knows the transaction. The ones after it get the chain's answer. */
  function delayNextAnswer() {
    let answer!: (resolution: PublishTransactionResolution) => void;
    const asked = vi.spyOn(chain, 'resolvePublishTransaction')
      .mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));
    return { asked, isWaiting: () => vi.waitFor(() => expect(asked).toHaveBeenCalledOnce()), sayNotFound: () => answer({ status: 'not-found' }) };
  }

  it('does not make the timer forget a transaction that whoever replaces the content has found pending', async () => {
    const { sealed, ...node } = await timedOutPublish();
    later(8 * 24 * 60 * MINUTE);
    const { asked, isWaiting, sayNotFound } = delayNextAnswer();
    const turn = settleUnconfirmedPublishes(node.agent);
    await isWaiting();
    chain.answers.set(txHash, { status: 'pending-mempool' });
    await expect(settleBeforeReplacing(node.agent, sealed.kaUal)).rejects.toMatchObject({ code: 'RPC_TIMEOUT', txHash });
    sayNotFound();
    await turn;
    await node.agent['workLifetime'].drain();
    expect(asked).toHaveBeenCalledTimes(3);
    expect(await records()).toHaveLength(1);
    expect(await hasOpenPublish(node.agent, sealed.kaUal)).toBe(true);

    chain.confirm(sealed);
    for (let next = 0; next < 10; next++) await timerTurn(node.agent); // It asks about old ones only every tenth time.
    await expectRecorded(node, sealed);
  });

  it('does not let new content in while the timer has found the transaction pending', async () => {
    const { sealed, ...node } = await timedOutPublish();
    later(5 * MINUTE);
    const { asked, isWaiting, sayNotFound } = delayNextAnswer();
    const replaces = settleBeforeReplacing(node.agent, sealed.kaUal);
    replaces.catch(() => {}); // Looked at below.
    await isWaiting();
    chain.answers.set(txHash, { status: 'pending-mempool' });
    await timerTurn(node.agent);
    sayNotFound();
    await expect(replaces).rejects.toMatchObject({ code: 'RPC_TIMEOUT', txHash });
    expect(asked).toHaveBeenCalledTimes(3);
  });
});
