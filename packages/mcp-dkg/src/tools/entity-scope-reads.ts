import type { DkgClient } from '../client.js';
import { isNotReady } from '../http-error.js';
import type { QueryArgs } from '../query-args.js';

const notReadyNote = (shown: string): string =>
  `\n\nShared memory is not ready yet, so only ${shown} is shown. Try again in a moment.`;

type ReadTier = 'published' | 'working';
const tierLabel = { published: 'published data', working: 'working memory' } as const;
type ReadPart = typeof tierLabel[ReadTier];

const onlyPartRead = (nothing: string, onlyRead: ReadPart): string =>
  `${nothing} in ${onlyRead}, the part that could be read. `
  + 'Shared memory is not ready yet, so it could not be read. Try again in a moment.';

/** The answer of an entity read that found nothing, in the view asked for or in the part that could be read. */
export const noTriplesAnswer = (subject: string, view: string, onlyRead?: ReadPart): string => onlyRead
  ? onlyPartRead(`No triples found for ${subject}`, onlyRead)
  : `No triples found for ${subject} (view=${view}).`;

/** The answer of an activity list with nothing in it: nothing is shown then, so it names what was read. */
export const noActivityAnswer = (onlyRead?: ReadPart): string =>
  onlyRead ? onlyPartRead('No activity found', onlyRead) : '(no activity)';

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
) {
  let fallback: ReadTier | undefined;
  const results = await Promise.all((scopes as readonly Scopes[number][]).map(async (scope) => {
    const besidePublished = 'includeSharedMemory' in scope && scope.includeSharedMemory === true;
    const canBeLeftOut = besidePublished || (scopes.length > 1 && 'graphSuffix' in scope);
    try {
      return [await read(scope, canBeLeftOut)];
    } catch (error) {
      if (!canBeLeftOut || !isNotReady(error)) throw error;
      fallback = besidePublished || scopes.some(item => 'includeSharedMemory' in item)
        ? 'published' : 'working';
      return besidePublished ? [await read({ ...scope, includeSharedMemory: false }, false)] : [];
    }
  }));
  const onlyRead = fallback && tierLabel[fallback];
  return { fallback, results: results.flat() as Result[], note: onlyRead ? notReadyNote(onlyRead) : '', onlyRead };
}

/** One query, by the same rule: its answer, and the note when shared memory was left out. */
export async function queryWithNote(client: DkgClient, args: QueryArgs) {
  const { results, note, onlyRead } = await readEntityScopes([args], (scope, notReadyIsFinal) =>
    client.query({ ...scope, notReadyIsFinal }));
  return { ...results[0]!, note, onlyRead };
}

type EntityScope = Pick<QueryArgs, 'view' | 'graphSuffix' | 'includeSharedMemory'>;

/** Limit incoming edges independently per tier only if the combined page filled up. */
export async function readEntityEdges(
  client: DkgClient, scopes: EntityScope[], contextGraphId: string, uri: string, prefixes: string,
  subGraphName?: string, agentAddress?: string,
) {
  const query = (sparql: string, scope: EntityScope, notReadyIsFinal: boolean) => client.query({
    sparql: `${prefixes}\n${sparql}`, contextGraphId, subGraphName, ...scope, notReadyIsFinal,
    ...(scope.view === 'working-memory' ? { agentAddress } : {}),
  });
  const outgoing = (scope: EntityScope, final: boolean) =>
    query(`SELECT DISTINCT ?p ?o WHERE { <${uri}> ?p ?o }`, scope, final);
  const incoming = (scope: EntityScope, final: boolean) =>
    query(`SELECT DISTINCT ?s ?p WHERE { ?s ?p <${uri}> } LIMIT 50`, scope, final);
  const initial = await readEntityScopes(scopes, (scope, final) => Promise.all([
    outgoing(scope, final),
    incoming(scope, final),
  ]));
  const fullCombinedPage = scopes.length === 1 && scopes[0]?.includeSharedMemory === true
    && !initial.fallback && (initial.results[0]?.[1].bindings?.length ?? 0) >= 50;
  const published = { includeSharedMemory: false };
  const shared = { graphSuffix: '_shared_memory' as const, includeSharedMemory: false };
  const split = fullCombinedPage
    ? await readEntityScopes([published, shared], incoming)
    : undefined;
  const unique = <T>(rows: T[]) => [...new Map(rows.map(row => [JSON.stringify(row), row])).values()];
  const { note, onlyRead } = split ?? initial;
  return {
    note, onlyRead,
    out: split?.fallback === 'published'
      ? unique((await outgoing(published, false)).bindings ?? [])
      : unique(initial.results.flatMap(([out]) => out.bindings ?? [])),
    inc: unique((split?.results ?? initial.results.map(([, inc]) => inc)).flatMap(inc => inc.bindings ?? [])),
  };
}
