import { Tfidf, embed, matches, tokens, validateFilters, type Snapshot } from '../features.ts';
import type { SearchRequest, SearchResponse } from '../contracts.ts';
import type { Method } from '../coordinator-contracts.ts';

// The signed Program source includes this immutable index as bundle data.
// BM25 stores the document-side score for each term. TF-IDF stores normalized
// document vectors. Query terms and hard filters are evaluated by the seller.
export function buildIndex(snapshot: Snapshot, method: Method, manifestDigest: string, generation: string) {
  const docs = snapshot.documents;
  const terms = docs.map((d) => tokens(d.text));
  const avg = terms.reduce((sum, d) => sum + d.length, 0) / docs.length;
  if (!Number.isFinite(avg) || avg <= 0) throw new Error('EMPTY_CORPUS');
  const model = new Tfidf(docs);
  const { vocabulary, idf } = model;
  const df = vocabulary.map((term) => terms.filter((d) => d.includes(term)).length);
  const k1 = 1.2,
    b = 0.75;
  const weights = terms.map((doc, i) => {
    if (method === 'vector') return model.embed(docs[i].text);
    return vocabulary.map((term, j) => {
      const tf = doc.filter((t) => t === term).length;
      const inverse = Math.log(1 + (docs.length - df[j] + 0.5) / (df[j] + 0.5));
      return (inverse * tf * (k1 + 1)) / (tf + k1 * (1 - b + (b * doc.length) / avg));
    });
  });
  return { snapshot, method, manifestDigest, generation, model: { vocabulary, idf }, weights };
}
export type Index = ReturnType<typeof buildIndex>;

export function retrieve(index: Index, request: SearchRequest): SearchResponse {
  const { snapshot, method, manifestDigest, generation, model, weights } = index;
  if (
    request.expectedManifestDigest !== manifestDigest ||
    request.requiredSnapshotRef !== snapshot.ref ||
    !Number.isSafeInteger(request.limit) ||
    request.limit < 1 ||
    request.limit > 100 ||
    typeof request.text !== 'string' ||
    !request.text.trim() ||
    request.text.length > 4096
  )
    throw new Error('INVALID_SEARCH_REQUEST');
  validateFilters(request.filters);
  const terms = new Set(tokens(request.text));
  const query =
    method === 'vector' ? embed(model, request.text) : model.vocabulary.map((t) => Number(terms.has(t)));
  const hits = snapshot.documents
    .flatMap((doc, i) => {
      if (!matches(doc, request.filters)) return [];
      const score = weights[i].reduce((sum, v, j) => sum + v * query[j], 0);
      if (!(score > 0)) return [];
      const { documentKey, offerIri, serviceId, seller, label, sourceRevision } = doc;
      return [{ documentKey, offerIri, serviceId, seller, label, sourceRevision, score }];
    })
    .sort((a, b) => b.score - a.score || (a.documentKey < b.documentKey ? -1 : 1))
    .slice(0, request.limit)
    .map((hit, i) => ({ ...hit, rank: i + 1 }));
  return {
    manifestDigest,
    generation,
    sourceRevisionManifest: snapshot.ref,
    indexedAt: snapshot.createdAt,
    method,
    partial: false,
    hits,
  };
}
