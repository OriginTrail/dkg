export const KNOWLEDGE_ASSETS_PREFIX = '/api/knowledge-assets';

/** Decode every segment, including ignored extras, so malformed paths keep their existing error boundary. */
export function parseKnowledgeAssetPath(path: string): {
  readonly name: string;
  readonly layer: string | undefined;
  readonly verb: string | undefined;
  readonly segmentCount: number;
} | null {
  const prefix = `${KNOWLEDGE_ASSETS_PREFIX}/`;
  if (!path.startsWith(prefix)) return null;
  const segments = path.slice(prefix.length).split('/').filter(Boolean).map(decodeURIComponent);
  const [name, layer, verb] = segments;
  return name === undefined ? null : { name, layer, verb, segmentCount: segments.length };
}
