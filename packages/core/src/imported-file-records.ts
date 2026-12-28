// SPDX-License-Identifier: Apache-2.0
import {
  contextGraphLayerPrefixCandidates,
  contextGraphMetaUri,
  validateContextGraphId,
} from './constants.js';
import { formatDkgContentHash, parseDkgContentHash } from './imported-artifact-bytes.js';
import { MemoryLayer } from './memory-model.js';

const DKG_ONTOLOGY = 'http://dkg.io/ontology/';
const CONTEXT_GRAPH_PREFIX = 'did:dkg:context-graph:';
const META_SUFFIX = contextGraphMetaUri('').slice(CONTEXT_GRAPH_PREFIX.length);
/** `[{sub-graph}/]assertion/{agent}/{name}`, what follows the context graph in the URI of an import. */
const IMPORT_TAIL = /^(?:([^/]+)\/)?assertion\/([^/]+)\/([^/]+)$/;
/** What precedes the layer, and the agent, in the graph of a shared or published asset. */
const SHARED_ASSET_GRAPH = /^did:dkg:context-graph:(.+)\/(?:_shared_memory|_verifiable_memory)\/([^/]+)\/[^/]+$/;
/**
 * The graphs of the earlier layouts, which hold the content of all agents: the data graph, the part of it that
 * was published into another context graph, the shared memory and a published version. No draft is in them.
 */
const COMMON_GRAPH = /^did:dkg:context-graph:((?:(?!_|assertion\/)[^/]+\/)*?(?!_|assertion$)[^/]+)(?:\/context\/\d+|\/_shared_memory|\/_verifiable_memory\/[^/]+)?$/;

/** One import of a file, as the node recorded it in the `_meta` graph of the context graph. */
export interface ImportedFileRecord {
  readonly contextGraphId: string;
  readonly subGraphName?: string;
  readonly agentAddress: string;
  readonly assertionUri: string;
  /** Shared or published content of the importing agent, or of an earlier layout, names this file as its source. */
  readonly shared: boolean;
}

export interface ImportedFileRecords {
  readonly records: readonly ImportedFileRecord[];
  /** The shared or published assets that name the file as their source. */
  readonly sharedAssets: readonly {
    /** `{context graph}` or `{context graph}/{sub-graph}`: the name alone does not tell which. */
    readonly contextGraphPath: string;
    /** Undefined for the earlier layouts, whose graphs do not name the author. */
    readonly agentAddress?: string;
  }[];
}

export interface ReadImportedFileRecordsParams {
  /** `keccak256:<hex>`, the form in which imports are recorded. */
  hash: string;
  query: (sparql: string) => Promise<{ type?: string; bindings?: Array<Record<string, unknown>> }>;
}

/**
 * Who imported a file, and whether its import was shared or published. Every
 * pattern starts from the hash, so the size of the store does not matter.
 */
export async function readImportedFileRecords(params: ReadImportedFileRecordsParams): Promise<ImportedFileRecords> {
  const parsed = parseDkgContentHash(params.hash);
  if (parsed?.algo !== 'keccak256') return { records: [], sharedAssets: [] };
  const hash = formatDkgContentHash(parsed.algo, parsed.hex);
  const result = await params.query(`SELECT DISTINCT ?g ?s WHERE {
    { GRAPH ?g { ?s <${DKG_ONTOLOGY}sourceFileHash> "${hash}" } }
    UNION { GRAPH ?g { ?s <${DKG_ONTOLOGY}mdIntermediateHash> "${hash}" } }
    UNION { GRAPH ?g { ?s <${DKG_ONTOLOGY}sourceFile> <urn:dkg:file:${hash}> } }
    UNION { GRAPH ?g { ?s <${DKG_ONTOLOGY}markdownForm> <urn:dkg:file:${hash}> } }
  }`);
  const imports = new Map<string, Omit<ImportedFileRecord, 'shared'>>();
  const contentGraphs = new Set<string>();
  for (const row of result.bindings ?? []) {
    const graph = iri(row.g);
    const record = parseImport(graph, iri(row.s));
    if (record) imports.set(record.assertionUri, record);
    else contentGraphs.add(graph);
  }
  const graphs = [...contentGraphs];
  return {
    records: [...imports.values()].map((record) => ({ ...record, shared: isShared(record, graphs) })),
    sharedAssets: graphs.flatMap((graph) => {
      const asset = SHARED_ASSET_GRAPH.exec(graph);
      if (asset) return [{ contextGraphPath: asset[1], agentAddress: asset[2] }];
      const common = COMMON_GRAPH.exec(graph);
      return common ? [{ contextGraphPath: common[1] }] : [];
    }),
  };
}

/** Only a row of a context graph's own `_meta` about an import of that same context graph is a record. */
function parseImport(graph: string, assertionUri: string): Omit<ImportedFileRecord, 'shared'> | undefined {
  if (!graph.startsWith(CONTEXT_GRAPH_PREFIX) || !graph.endsWith(META_SUFFIX)) return undefined;
  const contextGraphId = graph.slice(CONTEXT_GRAPH_PREFIX.length, -META_SUFFIX.length);
  // `…/assertion/{agent}/_meta` is the graph of a draft that is called `_meta`.
  if (!validateContextGraphId(contextGraphId).valid || /(?:^|\/)assertion\/[^/]+$/.test(contextGraphId)) return undefined;
  const base = `${CONTEXT_GRAPH_PREFIX}${contextGraphId}/`;
  const tail = assertionUri.startsWith(base) ? IMPORT_TAIL.exec(assertionUri.slice(base.length)) : null;
  if (!tail) return undefined;
  return { contextGraphId, ...(tail[1] ? { subGraphName: tail[1] } : {}), agentAddress: tail[2], assertionUri };
}

function isShared(record: Omit<ImportedFileRecord, 'shared'>, graphs: readonly string[]): boolean {
  const prefixes = [MemoryLayer.SharedWorkingMemory, MemoryLayer.VerifiableMemory].flatMap((layer) =>
    contextGraphLayerPrefixCandidates(record.contextGraphId, layer, record.agentAddress, record.subGraphName));
  const path = record.subGraphName ? `${record.contextGraphId}/${record.subGraphName}` : record.contextGraphId;
  return graphs.some((graph) => prefixes.some((prefix) => graph.startsWith(prefix)) || COMMON_GRAPH.exec(graph)?.[1] === path);
}

function iri(cell: unknown): string {
  const value = cell && typeof cell === 'object' && 'value' in cell ? (cell as { value?: unknown }).value : cell;
  return typeof value === 'string' ? value.replace(/^<|>$/g, '') : '';
}
