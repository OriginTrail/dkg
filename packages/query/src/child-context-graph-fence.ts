import { BoundedLruCache, contextGraphDataUri } from '@origintrail-official/dkg-core';
import type { GraphWriteRevisionSource, QueryResult } from '@origintrail-official/dkg-storage';
import { isDeclaredChildContextGraph } from './scoped-content-graph-catalog.js';

const MAX_REMEMBERED_NAMES = 1_024;

/**
 * Whether a sub-graph name is a context graph of its own on this node; then its graphs are never the
 * sub-graph's. The declaration is read beside the query it guards, and again when it was written to
 * meanwhile. An answer is reused only while the store reports, for all its writers, that nothing was
 * written to the declaration.
 */
export class ChildContextGraphFence {
  private readonly answers = new BoundedLruCache<string, { readonly generation: number; readonly declared: boolean }>(MAX_REMEMBERED_NAMES);

  constructor(private readonly revisions: GraphWriteRevisionSource | null) {}

  /** The answer of `run`, or `fenced` when the sub-graph name belongs to a child context graph. */
  async guard<T>(contextGraphId: string, subGraphName: string, query: (sparql: string) => Promise<QueryResult>,
    run: () => Promise<T>, fenced: () => T): Promise<T> {
    const declaration = `${contextGraphDataUri(`${contextGraphId}/${subGraphName}`)}/_meta`;
    const read = () => isDeclaredChildContextGraph(contextGraphId, subGraphName, query);
    const before = this.revisions?.getWriteRevision(declaration);
    const known = before?.stable && this.revisions?.writeRevisionCoverage === 'all-writers' ? this.answers.get(declaration) : undefined;
    const [result, declared] = await Promise.all([
      run(), known !== undefined && known.generation === before?.generation ? known.declared : read(),
    ]);
    const after = this.revisions?.getWriteRevision(declaration);
    if (before?.stable && after?.stable && after.generation === before.generation) {
      this.answers.set(declaration, { generation: before.generation, declared });
      return declared ? fenced() : result;
    }
    return declared || await read() ? fenced() : result;
  }
}
