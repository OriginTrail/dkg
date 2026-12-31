import type { DKGAgent } from '../../src/dkg-agent.js';
import { settleUnconfirmedPublishes } from '../../src/late-publish-record.js';

/** A turn of the timer, and then what it leaves to be done beside the node's other work. */
export async function timerTurn(agent: DKGAgent): Promise<void> {
  await settleUnconfirmedPublishes(agent);
  await agent['workLifetime'].drain();
}

/** The end of a test: nothing of these agents still runs, and could write to the store of the next one. */
export async function stopWork(agents: DKGAgent[]): Promise<void> {
  for (const agent of agents.splice(0)) {
    agent['workLifetime'].close();
    await agent['workLifetime'].drain();
  }
}
