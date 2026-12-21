import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import type { Filters, SearchRequest, SearchResponse } from './contracts.js';

export const digest = (value: unknown): string =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex');
export const tokens = (text: string): string[] =>
  text
    .normalize('NFC')
    .toLowerCase()
    .match(/[\p{L}\p{N}]+/gu) ?? [];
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
class Tfidf {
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
    const frequency = new Map<string, number>();
    for (const token of tokens(text)) frequency.set(token, (frequency.get(token) ?? 0) + 1);
    const vector = this.vocabulary.map((term, i) => (frequency.get(term) ?? 0) * this.idf[i]);
    const norm = Math.hypot(...vector);
    return norm ? vector.map((x) => Math.fround(x / norm)) : vector;
  }
}

/** Per-provider, persistent, immutable generations; all hard filters precede top-k. */
export class SearchIndex {
  private readonly db: DatabaseSync;
  readonly manifestDigest: string;
  constructor(
    file: string,
    readonly method: 'bm25' | 'vector',
    readonly projectionDigest: string,
  ) {
    this.manifestDigest = digest({
      version: 1,
      method,
      projectionDigest,
      backend: method === 'bm25' ? 'sqlite-fts5-unicode61-remove-diacritics-0' : 'tfidf-float32-cosine-v1',
    });
    this.db = new DatabaseSync(file);
    this.db.exec(`PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS generations(ref TEXT PRIMARY KEY, manifest TEXT NOT NULL, snapshot TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS documents(id INTEGER PRIMARY KEY, snapshot TEXT NOT NULL, key TEXT NOT NULL,
        document TEXT NOT NULL, vector TEXT NOT NULL, UNIQUE(snapshot,key));`);
  }
  build(snapshot: Snapshot): void {
    if (
      snapshot.projectionDigest !== this.projectionDigest ||
      snapshot.documents.length > 1000 ||
      new Set(snapshot.documents.map((d) => d.documentKey)).size !== snapshot.documents.length
    ) {
      throw new Error('INVALID_SNAPSHOT');
    }
    const expected = 'urn:prototype:snapshot:' + digest({ ...snapshot, ref: undefined });
    if (snapshot.ref !== expected) throw new Error('SNAPSHOT_CONTENT_MISMATCH');
    const existing = this.db
      .prepare('SELECT manifest, snapshot FROM generations WHERE ref=?')
      .get(snapshot.ref);
    if (existing) {
      if (existing.manifest !== this.manifestDigest || existing.snapshot !== JSON.stringify(snapshot))
        throw new Error('SNAPSHOT_CONFLICT');
      return;
    }
    const model = new Tfidf(snapshot.documents);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const table = 'fts_' + digest(snapshot.ref);
      this.db.exec(
        `CREATE VIRTUAL TABLE ${table} USING fts5(text, tokenize='unicode61 remove_diacritics 0')`,
      );
      for (const doc of snapshot.documents) {
        if (Buffer.byteLength(doc.text) > 16384) throw new Error('DOCUMENT_TOO_LARGE');
        const row = this.db
          .prepare('INSERT INTO documents(snapshot,key,document,vector) VALUES(?,?,?,?)')
          .run(snapshot.ref, doc.documentKey, JSON.stringify(doc), JSON.stringify(model.embed(doc.text)));
        this.db.prepare(`INSERT INTO ${table}(rowid,text) VALUES(?,?)`).run(row.lastInsertRowid, doc.text);
      }
      this.db
        .prepare('INSERT INTO generations VALUES(?,?,?)')
        .run(snapshot.ref, this.manifestDigest, JSON.stringify(snapshot));
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
  ready(ref: string, maxAgeMs: number, now = Date.now()): boolean {
    const row = this.db.prepare('SELECT manifest, snapshot FROM generations WHERE ref=?').get(ref);
    if (!row || row.manifest !== this.manifestDigest) return false;
    const snapshot = JSON.parse(String(row.snapshot)) as Snapshot;
    const age = now - Date.parse(snapshot.createdAt);
    return Number.isFinite(age) && age >= 0 && age <= maxAgeMs;
  }
  search(request: SearchRequest): SearchResponse {
    validateFilters(request.filters);
    if (
      request.expectedManifestDigest !== this.manifestDigest ||
      !this.ready(request.requiredSnapshotRef, 60_000) ||
      !Number.isInteger(request.limit) ||
      request.limit < 1 ||
      request.limit > 100 ||
      !request.text.trim() ||
      Buffer.byteLength(request.text) > 4096
    )
      throw new Error('SEARCH_REQUEST_REJECTED');
    const raw = this.db
      .prepare('SELECT snapshot FROM generations WHERE ref=?')
      .get(request.requiredSnapshotRef)!;
    const snapshot = JSON.parse(String(raw.snapshot)) as Snapshot;
    const rows = this.db
      .prepare('SELECT id,document,vector FROM documents WHERE snapshot=?')
      .all(snapshot.ref);
    let ranked: Array<{ document: Document; score: number }> = [];
    if (this.method === 'bm25') {
      const terms = [...new Set(tokens(request.text))];
      if (terms.length) {
        const query = terms.map((term) => '"' + term.replaceAll('"', '""') + '"').join(' OR ');
        const table = 'fts_' + digest(snapshot.ref);
        const candidates = this.db
          .prepare(
            `SELECT d.document, bm25(${table}) AS score
          FROM ${table} JOIN documents d ON d.id=${table}.rowid WHERE ${table} MATCH ? AND d.snapshot=?`,
          )
          .all(query, snapshot.ref);
        ranked = candidates.map((row) => ({
          document: JSON.parse(String(row.document)) as Document,
          score: -Number(row.score),
        }));
      }
    } else {
      const query = new Tfidf(snapshot.documents).embed(request.text);
      if (query.some(Boolean))
        ranked = rows
          .map((row) => ({
            document: JSON.parse(String(row.document)) as Document,
            score: (JSON.parse(String(row.vector)) as number[]).reduce((sum, v, i) => sum + v * query[i], 0),
          }))
          .filter((row) => row.score > 0);
    }
    // Validate filters even on zero candidates; an invalid filter is never an empty success.
    for (const doc of snapshot.documents) matches(doc, request.filters);
    ranked = ranked
      .filter((row) => matches(row.document, request.filters))
      .sort((a, b) => b.score - a.score || (a.document.documentKey < b.document.documentKey ? -1 : 1));
    return {
      manifestDigest: this.manifestDigest,
      generation: digest([this.method, snapshot.ref]),
      sourceRevisionManifest: snapshot.ref,
      indexedAt: snapshot.createdAt,
      method: this.method,
      partial: false,
      hits: ranked
        .slice(0, request.limit)
        .map(({ document: { text: _text, facets: _facets, ...doc }, score }, i) => ({
          ...doc,
          score,
          rank: i + 1,
        })),
    };
  }
  close(): void {
    this.db.close();
  }
}
