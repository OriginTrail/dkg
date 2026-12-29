// SPDX-License-Identifier: Apache-2.0
import { rowsForEveryStore } from '@origintrail-official/dkg-publisher';
import { OxigraphStore, type Quad, type QueryOptions, type QueryResult } from '@origintrail-official/dkg-storage';

/** Rows whose text depends on the store: letters outside ASCII, one of them in an IRI, an emoji, and control characters. */
export const ROWS_WITH_LETTERS: Quad[] = [
  ['urn:asset:letters', '"café"'], ['urn:asset:letters', '"Žuti čaj"@hr'], ['urn:asset:letters', '"party \u{1F389}"'],
  ['urn:asset:letters', '"5"^^<urn:unit:kafić>'], ['urn:asset:kafić', '"plain"'], ['urn:asset:letters', 'urn:asset:kafić'], ['urn:asset:letters', String.raw`"a \"b\" \\u00E9 \n \b \f"`],
].map(([subject, object], row) => ({ subject: subject!, predicate: `urn:says:${row}`, object: object!, graph: '' }));

/** The rows as Blazegraph answers a CONSTRUCT with them, worked out without the code under test. */
export const asBlazegraphAnswers = (rows: readonly Quad[]): Quad[] => rows.map((quad) => (!quad.object.startsWith('"') ? { ...quad } : {
  ...quad,
  object: quad.object.replace(/\\[\s\S]|[^\x20-\x7e]/g, (part) => (part === '\\b' ? '\\u0008' : part === '\\f' ? '\\u000C'
    : part.length === 2 ? part : `\\u${part.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')}`)),
}));

/** A store that gives the rows of a CONSTRUCT in the text that Blazegraph gives, and like it the letters in a SELECT. */
export class BlazegraphTextStore extends OxigraphStore {
  override async query(sparql: string, options?: QueryOptions): Promise<QueryResult> {
    const result = await super.query(sparql, options);
    return result.type === 'quads' ? { ...result, quads: asBlazegraphAnswers(result.quads) } : result;
  }
}

/** A store that gives the rows of a CONSTRUCT with their letters, also in the test run on Blazegraph. */
export class LettersStore extends OxigraphStore {
  override async query(sparql: string, options?: QueryOptions): Promise<QueryResult> {
    const result = await super.query(sparql, options);
    return result.type === 'quads' ? { ...result, quads: rowsForEveryStore(result.quads) } : result;
  }
}
