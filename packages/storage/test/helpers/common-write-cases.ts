import type { TripleStore } from '../../src/triple-store.js';
import type { ReadGraphWriteOptions } from '../../src/read-graph/adapter-contract.js';
import { authorCommitInput } from '../rfc64-author-commit-cas-harness.js';
import { ASSET, G, META, P, q, S } from './write-request-recording.js';

/** The write methods every recording adapter supplies; no adapter implementation is imported. */
export type CommonWriteStore = Required<Pick<TripleStore,
  'insert' | 'delete' | 'deleteByPattern' | 'deleteByPatternWithoutCount' | 'deleteBySubjectPrefix'
  | 'dropGraph' | 'update' | 'replaceGraph' | 'replaceGraphAndSubject' | 'replaceSubject'
  | 'replaceSubjectAndInsert' | 'rfc64AuthorCommitCasV1'>>;
export interface WriteRequestCase<Store> {
  readonly name: string;
  readonly dataRequest: number;
  readonly run: (store: Store, options?: ReadGraphWriteOptions) => Promise<unknown>;
}

/** Adapters select their data-request indices; the calls and arguments stay common. */
export const COMMON_WRITE_CASES: readonly WriteRequestCase<CommonWriteStore>[] = [
  { name: 'insert', dataRequest: 0,
    run: (store, options) => store.insert([q(S, '"one"'), q(S, '"two"')], options) },
  { name: 'delete', dataRequest: 0,
    run: (store, options) => store.delete([q(S, '"one"')], options) },
  { name: 'delete with a blank node', dataRequest: 0,
    run: (store, options) => store.delete([q('_:b1', '"one"')], options) },
  { name: 'deleteByPattern', dataRequest: 0,
    run: (store, options) => store.deleteByPattern({ graph: G, subject: S }, options) },
  { name: 'deleteByPatternWithoutCount', dataRequest: 0,
    run: (store, options) => store.deleteByPatternWithoutCount({ graph: G, predicate: P }, options) },
  { name: 'deleteBySubjectPrefix', dataRequest: 0,
    run: (store, options) => store.deleteBySubjectPrefix(G, 'urn:test:write-requests:s', options) },
  { name: 'dropGraph', dataRequest: 0,
    run: (store, options) => store.dropGraph(G, options) },
  { name: 'update', dataRequest: 0,
    run: (store, options) => store.update(
      `DELETE WHERE { GRAPH <${G}> { <${S}> ?p ?o } }`, { ...options, touchedGraphs: [G] }) },
  { name: 'replaceGraph', dataRequest: 0,
    run: (store, options) => store.replaceGraph(G, [q(S, '"one"'), q(S, '"two"')], options) },
  { name: 'replaceGraph with no quads', dataRequest: 0,
    run: (store, options) => store.replaceGraph(G, [], options) },
  { name: 'replaceGraphAndSubject', dataRequest: 0,
    run: (store, options) => store.replaceGraphAndSubject(
      G, ASSET.graphQuads, META, ASSET.metadataSubject, ASSET.metadataQuads, options) },
  { name: 'replaceSubject', dataRequest: 0,
    run: (store, options) => store.replaceSubject(G, S, [q(S, '"one"')], options) },
  { name: 'replaceSubjectAndInsert', dataRequest: 0,
    run: (store, options) => store.replaceSubjectAndInsert(
      G, S, [q(S, '"one"')], [q('urn:test:write-requests:s3', '"three"')], options) },
  { name: 'rfc64AuthorCommitCasV1', dataRequest: 0,
    run: (store, options) => store.rfc64AuthorCommitCasV1(authorCommitInput(), options) },
];

/** The worker has no asset-group capability; its suite deliberately leaves this case out. */
export const ASSET_GROUP_WRITE: WriteRequestCase<Required<Pick<TripleStore, 'replaceAssetGroup'>>> = {
  name: 'replaceAssetGroup', dataRequest: 0,
  run: (store, options) => store.replaceAssetGroup([ASSET], options),
};
