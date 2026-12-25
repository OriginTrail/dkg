import { DkgHttpError } from '../http-error.js';

const SHARED_MEMORY_LEFT_OUT =
  '\n\nShared memory is not ready yet, so only working memory is shown. Try again in a moment.';

const isNotReady = (error: unknown): boolean => error instanceof DkgHttpError && error.status === 503
  && (error.body as { code?: unknown } | undefined)?.code === 'CONTEXT_GRAPH_READ_AUTHORITY_UNAVAILABLE';

/**
 * Read an entity from each scope. A shared memory that is not ready yet, shortly
 * after a start, is left out where working memory is read beside it, with a note
 * to add to the answer, and is asked `once`. On its own, its error stands.
 */
export async function readEntityScopes<Scopes extends readonly object[], Result>(
  scopes: Scopes,
  read: (scope: Scopes[number], once: boolean) => Promise<Result>,
): Promise<{ results: Result[]; note: string }> {
  let note = '';
  const results = await Promise.all((scopes as readonly Scopes[number][]).map(async (scope) => {
    const canBeLeftOut = scopes.length > 1 && 'graphSuffix' in scope;
    try {
      return [await read(scope, canBeLeftOut)];
    } catch (error) {
      if (!canBeLeftOut || !isNotReady(error)) throw error;
      note = SHARED_MEMORY_LEFT_OUT;
      return [];
    }
  }));
  return { results: results.flat(), note };
}
