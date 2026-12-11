import type { DKGAgent } from '@origintrail-official/dkg-agent';
import type { CatchupRunner, CatchupExecutionRunner } from './catchup-runner.js';

/** Preparation stays on the host: authority evidence never crosses Worker RPC. */
export function withCatchupPreparation(agent: DKGAgent, runner: CatchupExecutionRunner): CatchupRunner {
  const lifetime = new AbortController();
  const assertOpen = () => { if (lifetime.signal.aborted) throw new Error('Catch-up runner is closed'); };
  return {
    async run({ admissionAuthority, ...request }) {
      assertOpen();
      const prepare = () => agent.prepareContextGraphCatchupMetadata(
        request.contextGraphId, admissionAuthority, lifetime.signal,
      ).catch(() => undefined);
      const metadata = await prepare();
      assertOpen();
      const result = await runner.run(request);
      // A disconnected holder can return during the peer walk. Repeat only
      // a transport miss; a deferred run will prepare again on its next turn.
      if (!lifetime.signal.aborted && (metadata === 'not-found' || metadata === 'no-connected-peers') && !(result.deferredBackpressure > 0)
        && !agent.resolveContextGraphIdAlias?.(request.contextGraphId)) {
        await prepare();
      }
      return result;
    },
    close: () => { lifetime.abort(); return runner.close(); },
  };
}
