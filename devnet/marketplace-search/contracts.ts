/** RFC contracts, not an installed SDK module. Bounds are enforced by grants. */
export type Filters = {
  serviceKinds?: string[];
  tasks?: string[];
  inputTypes?: string[];
  outputTypes?: string[];
  languages?: string[];
  sellers?: string[];
};
export type SearchRequest = {
  text: string;
  limit: number;
  filters: Filters;
  expectedManifestDigest: string;
  requiredSnapshotRef: string;
};
export type Hit = {
  documentKey: string;
  offerIri: string;
  serviceId: string;
  seller: string;
  rank: number;
  score: number;
  label: string;
  sourceRevision: string;
};
export type SearchResponse = {
  manifestDigest: string;
  generation: string;
  sourceRevisionManifest: string;
  indexedAt: string;
  method: 'bm25' | 'vector';
  partial: boolean;
  hits: Hit[];
};
export type Candidate = Omit<Hit, 'rank' | 'score'>;
export type RerankRequest = {
  text: string;
  candidates: Candidate[];
  limit: number;
};
export type RerankResponse = {
  modelRevision: string;
  ranked: Array<{ documentKey: string; score: number }>;
};
export type PlannerRequest = {
  goal: string;
  originalFilters: Filters;
  queries: string[];
  candidates: Array<{ documentKey: string; label: string }>;
};
export type PlannerResponse = { action: 'retrieve'; text: string } | { action: 'finish' };
