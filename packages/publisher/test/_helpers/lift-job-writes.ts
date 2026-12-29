import type { TripleStore } from '@origintrail-official/dkg-storage';
import { CONTROL_STATUS } from '../../src/async-lift-control-plane.js';

/**
 * Stand between the queue and every write of a job record, whichever way it is written: the plain replacement,
 * or the update that names the record it replaces. `write` runs it, now or later; an update is checked by the
 * store when it runs.
 */
export function interceptJobWrites(
  store: TripleStore,
  intercept: (status: string, write: () => Promise<void>) => Promise<void>,
): void {
  const replace = store.replaceSubjectAndInsert!.bind(store);
  const update = store.update!.bind(store);
  store.replaceSubjectAndInsert = async (...args) => {
    const status = args[2].find((quad) => quad.predicate === CONTROL_STATUS)?.object;
    await (status === undefined ? replace(...args) : intercept(JSON.parse(status), () => replace(...args)));
  };
  store.update = async (sparql, options) => {
    const inserted = sparql.slice(sparql.indexOf('INSERT {'));
    const status = new RegExp(`<${CONTROL_STATUS}> "(\\w+)"`).exec(inserted)?.[1];
    await (status === undefined ? update(sparql, options) : intercept(status, () => update(sparql, options)));
  };
}
