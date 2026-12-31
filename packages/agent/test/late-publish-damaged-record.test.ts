// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it, vi } from 'vitest';
import { settleBeforeReplacing } from '../src/late-publish-record.js';
import { RECORDS, latePublishFixture } from './_helpers/late-publish.js';
import { timerTurn } from './_helpers/timer-turn.js';

describe('a kept transaction that cannot be read', () => {
  const late = latePublishFixture();

  it('does not keep the timer from the other assets, and still protects its own', async () => {
    const { sealed, ...node } = await late.timedOutPublish();
    const damaged = `${sealed.kaUal.slice(0, sealed.kaUal.lastIndexOf('/'))}/999`;
    const subject = `${RECORDS}:0xbad`;
    await late.store.insert([
      { graph: RECORDS, subject, predicate: `${RECORDS}:ual`, object: `"${damaged}"` },
      { graph: RECORDS, subject, predicate: `${RECORDS}:record`, object: '"damaged"' },
    ]);
    const why = `A publish transaction that this node keeps for ${damaged} cannot be read`;
    const logged = vi.spyOn(node.agent['log'], 'debug');
    late.chain.confirm(sealed);
    await timerTurn(node.agent);
    expect(await node.history()).toMatchObject({ state: 'published' });
    expect(await late.records()).toMatchObject([{ tx: subject }]);
    expect(logged).toHaveBeenCalledWith(expect.anything(), why);

    await timerTurn(node.agent); // It is the only one that is still kept.
    await expect(settleBeforeReplacing(node.agent, damaged)).rejects.toThrow(why);
    await expect(settleBeforeReplacing(node.agent, sealed.kaUal)).resolves.toBe(false);
  });
});
