import type { Filters } from './contracts.ts';
// Keep the same tokenizer in Node and the Wasm guest (Latin and Cyrillic).
// The guest RegExp engine does not implement Unicode property escapes.
export const tokens = (text: string): string[] =>
  (typeof text.normalize === 'function' ? text.normalize('NFC') : text)
    .toLowerCase()
    .match(/[a-z0-9\u00c0-\u00d6\u00d8-\u00f6\u00f8-\u024f\u0400-\u052f]+/g) ?? [];
export interface Document {
  documentKey: string;
  offerIri: string;
  serviceId: string;
  seller: string;
  label: string;
  sourceRevision: string;
  text: string;
  facets: Required<Filters>;
}
export interface Snapshot {
  ref: string;
  createdAt: string;
  projectionDigest: string;
  documents: Document[];
}
export function validateFilters(filters: Filters): void {
  if (!filters || typeof filters !== 'object' || Array.isArray(filters))
    throw new Error('UNSUPPORTED_FILTER');
  const allowed = ['serviceKinds', 'tasks', 'inputTypes', 'outputTypes', 'languages', 'sellers'];
  for (const [key, values] of Object.entries(filters))
    if (
      !allowed.includes(key) ||
      !Array.isArray(values) ||
      !values.length ||
      values.some((value) => typeof value !== 'string' || !value)
    )
      throw new Error('UNSUPPORTED_FILTER');
}
export function matches(document: Document, filters: Filters): boolean {
  validateFilters(filters);
  return Object.entries(filters).every(([key, values]) => {
    if (
      !Object.hasOwn(document.facets, key) ||
      !Array.isArray(values) ||
      !values.length ||
      values.some((value) => typeof value !== 'string')
    )
      throw new Error('UNSUPPORTED_FILTER');
    return values.some((value) => document.facets[key as keyof Filters].includes(value));
  });
}

/** Local vector baseline, not a learned semantic model. Persist its corpus vocabulary. */
export class Tfidf {
  readonly vocabulary: string[];
  readonly idf: number[];
  constructor(documents: Document[]) {
    const terms = documents.map((d) => new Set(tokens(d.text)));
    this.vocabulary = [...new Set(terms.flatMap((t) => [...t]))].sort();
    this.idf = this.vocabulary.map((t) =>
      Math.log(1 + documents.length / (1 + terms.filter((d) => d.has(t)).length)),
    );
  }
  embed(text: string): number[] {
    return embed(this, text);
  }
}
export function embed(model: Pick<Tfidf, 'vocabulary' | 'idf'>, text: string): number[] {
  const frequency = new Map<string, number>();
  for (const token of tokens(text)) frequency.set(token, (frequency.get(token) ?? 0) + 1);
  const vector = model.vocabulary.map((term, i) => (frequency.get(term) ?? 0) * model.idf[i]);
  const norm = Math.hypot(...vector);
  return norm ? vector.map((x) => Math.fround(x / norm)) : vector;
}
