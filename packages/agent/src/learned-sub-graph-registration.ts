import { ensureSubGraphRegistration, withKeyedLocks, type SubGraphRegistration } from '@origintrail-official/dkg-publisher';
import { GraphManager, type TripleStore } from '@origintrail-official/dkg-storage';

interface LearnedSubGraphPorts {
  readonly store: TripleStore;
  readonly writeLocks: Map<string, Promise<void>>;
  isKnownChildContextGraph(contextGraphId: string, subGraphName: string): Promise<boolean>;
}

/** Materialize graphs before publishing registration; retries also repair older partial registrations. */
export async function registerLearnedSubGraph(
  ports: LearnedSubGraphPorts,
  registration: SubGraphRegistration,
  source: string,
): Promise<boolean> {
  const { contextGraphId, subGraphName } = registration;
  return withKeyedLocks(ports.writeLocks, [`${contextGraphId}\0${subGraphName}\0sub-graph-registration`], async () => {
    if (await ports.isKnownChildContextGraph(contextGraphId, subGraphName)) return false;
    await new GraphManager(ports.store).ensureSubGraph(contextGraphId, subGraphName);
    return (await ensureSubGraphRegistration(ports.store, registration, { source })).registered;
  });
}
