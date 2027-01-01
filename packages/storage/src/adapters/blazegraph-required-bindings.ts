// SPDX-License-Identifier: Apache-2.0
import { requiredSelectBindings } from '@origintrail-official/dkg-rdf-utils/sparql';
import type { QueryResult } from '../triple-store.js';

let nextWarning = 0;

/** Buffered SELECT only. No partial answer escapes before a retry. */
export async function readCompleteBlazegraphResult(source: string, read: () => Promise<QueryResult>): Promise<QueryResult> {
  let required: Set<string> | undefined;
  const needsRetry = (answer: QueryResult): boolean => {
    if (answer.type !== 'bindings' || !answer.bindings.length) return false;
    // A truncated header can omit the very variable missing from every row.
    required ??= requiredSelectBindings(source);
    if (!required.size) return false;
    for (const row of answer.bindings) {
      for (const key of required) {
        if (!Object.hasOwn(row, key) || row[key] === undefined) return true;
      }
    }
    return false;
  };
  let answer = await read();
  for (let attempt = 0; attempt < 2 && needsRetry(answer); attempt++) {
    if (Date.now() >= nextWarning) {
      nextWarning = Date.now() + 60_000;
      console.warn('[BlazegraphStore] Missing a required SELECT binding. Retrying the buffered read.');
    }
    answer = await read();
  }
  return answer;
}
