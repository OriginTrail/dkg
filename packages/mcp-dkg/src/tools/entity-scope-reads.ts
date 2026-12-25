import type { DkgClient } from '../client.js';
import { isNotReady } from '../http-error.js';
import type { QueryArgs } from '../query-args.js';

const notReadyNote = (shown: string): string =>
  `\n\nShared memory is not ready yet, so only ${shown} is shown. Try again in a moment.`;

/**
 * Read from each scope. A shared memory that is not ready yet, shortly after a
 * start, is left out where something else is read beside it, with a note to add
 * to the answer: working memory in a scope of its own, or published data in the
 * same scope (`includeSharedMemory`), which is then read again without it. The
 * first read of such a scope gets `notReadyIsFinal`. On its own, its error stands.
 */
export async function readEntityScopes<Scopes extends readonly object[], Result>(
  scopes: Scopes,
  read: (scope: Scopes[number], notReadyIsFinal: boolean) => Promise<Result>,
): Promise<{ results: Result[]; note: string }> {
  let note = '';
  const results = await Promise.all((scopes as readonly Scopes[number][]).map(async (scope) => {
    const besidePublished = 'includeSharedMemory' in scope && scope.includeSharedMemory === true;
    const canBeLeftOut = besidePublished || (scopes.length > 1 && 'graphSuffix' in scope);
    try {
      return [await read(scope, canBeLeftOut)];
    } catch (error) {
      if (!canBeLeftOut || !isNotReady(error)) throw error;
      note = notReadyNote(besidePublished ? 'published data' : 'working memory');
      return besidePublished ? [await read({ ...scope, includeSharedMemory: false }, false)] : [];
    }
  }));
  return { results: results.flat() as Result[], note };
}

/** One query, by the same rule: its answer, and the note when shared memory was left out. */
export async function queryWithNote(client: DkgClient, args: QueryArgs) {
  const { results, note } = await readEntityScopes([args], (scope, notReadyIsFinal) =>
    client.query({ ...scope, notReadyIsFinal }));
  return { ...results[0]!, note };
}
