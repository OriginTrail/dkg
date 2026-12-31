import { readFile, writeFile } from 'node:fs/promises';
import { conceptIdToKaName, type BundleImport } from '@origintrail-official/dkg-okf';
import type { ApiClient } from './api-client.js';
import { batchEntityQuads, type PublishQuad } from './batching.js';

export type OkfImportStage = 'draft' | 'written' | 'finalized' | 'swm';
export type OkfLifecycleClient = Pick<ApiClient, 'createKnowledgeAsset' | 'knowledgeAssetWrite'
  | 'knowledgeAssetDiscard' | 'knowledgeAssetFinalize' | 'knowledgeAssetShare'>;
const CHUNK = 5000;
const stageRank: Record<OkfImportStage, number> = { draft: 0, written: 1, finalized: 2, swm: 3 };

export interface OkfLifecycleImportOptions {
  client: OkfLifecycleClient;
  concepts: BundleImport['concepts'];
  contextGraphId: string;
  subGraphName?: string;
  graph: string;
  manifestPath: string;
  replace: boolean;
  share: boolean;
  notice(message: string): void;
  progress(result: { concept: BundleImport['concepts'][number]; layer: 'WM' | 'SWM'; wrote: boolean; shared: boolean }): void;
}

function normalizeStage(value: unknown): OkfImportStage | undefined {
  if (value === 'wm' || value === 'written') return 'written';
  if (value === 'draft' || value === 'finalized' || value === 'swm') return value;
  return undefined;
}

class OkfManifestTargetError extends Error { readonly httpStatus = 400; }

/** Decode old done/wm checkpoints, but never resume progress in another sub-graph. */
async function readStages(options: OkfLifecycleImportOptions): Promise<Map<string, OkfImportStage>> {
  const stages = new Map<string, OkfImportStage>();
  if (options.replace) return stages;
  let decoded: unknown;
  try { decoded = JSON.parse(await readFile(options.manifestPath, 'utf-8')); }
  catch { return stages; } // Existing contract: unreadable/corrupt manifests restart by KA name.
  if (decoded === null || typeof decoded !== 'object') return stages;
  const prev = decoded as Record<string, unknown>;
  if (prev.contextGraphId !== options.contextGraphId) return stages;
  const perConcept = prev.mode === undefined || prev.mode === 'per-concept';
  const hasStages = prev.stages !== null && typeof prev.stages === 'object';
  if (perConcept && (hasStages || Array.isArray(prev.done)) && prev.subGraphName !== options.subGraphName) {
    const target = prev.subGraphName ? `sub-graph "${prev.subGraphName}"` : 'the root context graph';
    const requested = options.subGraphName ? `sub-graph "${options.subGraphName}"` : 'the root context graph';
    throw new OkfManifestTargetError(`Refusing to resume OKF manifest "${options.manifestPath}": it belongs to ${target}, ` +
      `but this import targets ${requested}. Use --replace to rebuild this target intentionally, or pass a target-specific --manifest path.`);
  }
  if (prev.subGraphName !== options.subGraphName) return stages;
  if (!perConcept) {
    options.notice('  warning: ignoring incompatible OKF manifest; starting per-concept lifecycle import.');
  } else if (hasStages) {
    for (const [id, value] of Object.entries(prev.stages as object)) {
      const stage = normalizeStage(value);
      if (stage) stages.set(id, stage);
    }
  } else if (Array.isArray(prev.done)) {
    for (const id of prev.done) if (typeof id === 'string') stages.set(id, 'written');
  }
  return stages;
}

/** The one owner of create → batched write → finalize → share and durable resume checkpoints. */
export async function runOkfLifecycleImport(options: OkfLifecycleImportOptions) {
  const { client, concepts, contextGraphId, subGraphName, graph, manifestPath, notice } = options;
  const stages = await readStages(options);
  const checkpoint = async (id: string, stage: OkfImportStage) => {
    stages.set(id, stage);
    await writeFile(manifestPath, JSON.stringify({ contextGraphId, ...(subGraphName ? { subGraphName } : {}),
      mode: 'per-concept', stages: Object.fromEntries(stages) }, null, 2));
  };
  const targetStage: OkfImportStage = options.share ? 'swm' : 'written';
  const layer = options.share ? 'SWM' : 'WM';
  let written = 0;
  let created = 0;
  let shared = 0;
  for (const concept of concepts) {
    const name = conceptIdToKaName(concept.conceptId);
    const current = stages.get(concept.conceptId);
    if (current && stageRank[current] >= stageRank[targetStage]) continue;
    const needWrite = current === undefined || current === 'draft';
    if (needWrite) {
      const quads = concept.quads.map(q => ({ subject: q.subject, predicate: q.predicate, object: q.object, graph }));
      if (options.replace || current === 'draft') await discardOkfAssetDraft(client, contextGraphId, name, subGraphName);
      await client.createKnowledgeAsset(contextGraphId, name, { subGraphName });
      created += 1;
      await checkpoint(concept.conceptId, 'draft');
      written += await writeOkfAssetBatches(client, contextGraphId, name, quads, subGraphName, notice);
      await checkpoint(concept.conceptId, 'written');
    }
    if (options.share) {
      const afterWrite = stages.get(concept.conceptId);
      if (!afterWrite || stageRank[afterWrite] < stageRank.finalized) {
        await client.knowledgeAssetFinalize(contextGraphId, name, { subGraphName });
        await checkpoint(concept.conceptId, 'finalized');
      }
      await shareOkfAsset(client, contextGraphId, name, subGraphName);
      shared += 1;
      await checkpoint(concept.conceptId, 'swm');
    }
    options.progress({ concept, layer, wrote: needWrite, shared: options.share });
  }
  return { layer, written, created, shared };
}

// KA name for a concept: DKG asset names cannot contain '/', so path
// separators use the mapper's collision-safe escaping (the RDF subject IRI keeps
// the original '/'). See `conceptIdToKaName` in @origintrail-official/dkg-okf.


const isPayloadTooLarge = (e: unknown) => (e as { httpStatus?: number })?.httpStatus === 413;

async function writeOkfAssetBatch(
  client: OkfLifecycleClient,
  contextGraphId: string,
  name: string,
  batch: PublishQuad[],
  subGraphName: string | undefined,
  notice: (message: string) => void,
): Promise<number> {
  try {
    const res = await client.knowledgeAssetWrite(contextGraphId, name, batch, { subGraphName });
    return res.written ?? batch.length;
  } catch (e) {
    if (isPayloadTooLarge(e) && batch.length > 1) {
      const mid = Math.floor(batch.length / 2);
      notice(`  413 on ${batch.length} quads - splitting into ${mid}/${batch.length - mid}`);
      return (await writeOkfAssetBatch(client, contextGraphId, name, batch.slice(0, mid), subGraphName, notice)) +
        (await writeOkfAssetBatch(client, contextGraphId, name, batch.slice(mid), subGraphName, notice));
    }
    throw e;
  }
}

async function writeOkfAssetBatches(
  client: OkfLifecycleClient,
  contextGraphId: string,
  name: string,
  quads: PublishQuad[],
  subGraphName: string | undefined,
  notice: (message: string) => void,
): Promise<number> {
  let count = 0;
  for (const batch of batchEntityQuads(quads, { maxBatchQuads: CHUNK, splitOversizedEntities: true })) {
    count += await writeOkfAssetBatch(client, contextGraphId, name, batch, subGraphName, notice);
  }
  return count;
}

async function discardOkfAssetDraft(
  client: OkfLifecycleClient,
  contextGraphId: string,
  name: string,
  subGraphName?: string,
): Promise<void> {
  try {
    await client.knowledgeAssetDiscard(contextGraphId, name, { subGraphName });
  } catch (e) {
    if ((e as { httpStatus?: number })?.httpStatus === 404) return;
    throw e;
  }
}

async function shareOkfAsset(
  client: OkfLifecycleClient,
  contextGraphId: string,
  name: string,
  subGraphName?: string,
): Promise<void> {
  const shareResult = await client.knowledgeAssetShare(contextGraphId, name, {
    subGraphName,
    entities: 'all',
  });
  if (shareResult.swmShared !== true) {
    throw new Error(`Knowledge Asset "${name}" share did not report swmShared:true`);
  }
}

