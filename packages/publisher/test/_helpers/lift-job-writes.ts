import type { Quad, TripleStore } from '@origintrail-official/dkg-storage';
import { CONTROL_STATUS } from '../../src/async-lift-control-plane.js';

/**
 * Stand between the queue and every write of a job record, whichever way it is written: the plain replacement,
 * or the update that names the record it replaces. The status is that of the quads which the write declares.
 * `write` runs it, now or later; an update is checked by the store when it runs.
 */
export function interceptJobWrites(
  store: TripleStore,
  intercept: (status: string, write: () => Promise<void>) => Promise<void>,
): void {
  const replace = store.replaceSubjectAndInsert!.bind(store);
  const update = store.update!.bind(store);
  const run = (written: readonly Quad[] | undefined, write: () => Promise<void>) => {
    const status = written?.find((quad) => quad.predicate === CONTROL_STATUS)?.object;
    return status === undefined ? write() : intercept(JSON.parse(status), write);
  };
  store.replaceSubjectAndInsert = async (...args) => run(args[2], () => replace(...args));
  store.update = async (sparql, options) => run(options?.change?.quads, () => update(sparql, options));
}
