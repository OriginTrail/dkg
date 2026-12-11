import type { DKGAgent } from '@origintrail-official/dkg-agent';
import type { CatchupRunner, CatchupExecutionRunner } from './catchup-runner.js';

/** Preparation and alias continuation stay on the host; authority never crosses Worker RPC. */
export function withCatchupPreparation(agent: DKGAgent, runner: CatchupExecutionRunner): CatchupRunner {
  const lifetime = new AbortController();
  const assertOpen = () => { if (lifetime.signal.aborted) throw new Error('Catch-up runner is closed'); };
  return {
    async run({ admissionAuthority, onContextGraphResolved, ...request }) {
      assertOpen();
      const prepare = (contextGraphId: string) => agent.prepareContextGraphCatchupMetadata(
        contextGraphId, admissionAuthority, lifetime.signal,
      ).catch(() => undefined);
      const walk = async (contextGraphId: string) => {
        const metadata = await prepare(contextGraphId);
        assertOpen();
        return { metadata, result: await runner.run({ ...request, contextGraphId }) };
      };
      let contextGraphId = request.contextGraphId;
      let completed = await walk(contextGraphId);
      // A verified name-hash resolution continues the same host job under its
      // cleartext id. Only the final walk owns the post-walk metadata retry.
      const alias = agent.resolveContextGraphIdAlias?.(contextGraphId);
      if (alias && alias !== contextGraphId) {
        assertOpen();
        contextGraphId = alias;
        onContextGraphResolved?.(alias);
        completed = await walk(contextGraphId);
      }
      // A disconnected holder can return during the peer walk. Repeat only
      // a transport miss; a deferred run prepares again on its next turn.
      if (!lifetime.signal.aborted
        && (completed.metadata === 'not-found' || completed.metadata === 'no-connected-peers')
        && !(completed.result.deferredBackpressure > 0)) {
        await prepare(contextGraphId);
      }
      return completed.result;
    },
    close: () => { lifetime.abort(); return runner.close(); },
  };
}
