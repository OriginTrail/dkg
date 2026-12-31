import {
  DKG_ENTITY,
  DKG_ROOT_ENTITY_LEGACY,
  ENTITY_PRED_ALT,
  contextGraphWorkspaceMetaGraphUri,
} from '@origintrail-official/dkg-core';
import {
  GraphManager,
  deleteByPatternWithoutCount,
  invalidateSwmMaterializationWitness,
  tryReplaceGraphAtomically,
  type Quad,
  type TripleStore,
} from '@origintrail-official/dkg-storage';
import { literalsNotEveryStoreTakes, type DurableRootAtomicCompanionResolver } from
  '@origintrail-official/dkg-publisher';
import {
  canonicalizeGraphScopedSwmHeadRows,
  type GraphScopedSwmRecoveryDescriptor,
} from '../graph-scoped-swm-recovery.js';
import { type OversizeGuardHooks } from
  '../oversize-filter.js';
import { insertKeepingOnePublishedAt } from '../swm-operation-published-at.js';
import { sharedMemoryOwnershipKeyFromGraph } from '../shared-memory-graphs.js';
import type { RecoveryExecutionAdmission } from './recovery-execution-guard.js';
import { canonicalQuadKey } from './quad-key.js';
import { tryToWrite } from './store-trial-write.js';
import type { SharedMemorySnapshotMaterializer } from './swm-snapshot-materializer.js';
import { laterShareOfSameVersionIsHeld, laterVersionIsPublished, publishKeepsStoredHead } from './swm-stored-head-proof.js';

/**
 * WS-0.0: per-root REPLACE apply for SWM recovery.
 *
 * The shared incremental sync path applies pulled rows via a blind additive
 * `storeInsert` ([shared-memory-sync.ts]) — a set-UNION of triples. That is
 * correct for cold-start (empty target) but **corrupts** recovery into a
 * non-empty store: recovering `status=v2` into a store that already holds
 * `status=v1` leaves BOTH on the subject (`{v1, v2}`), permanently, for any
 * single-valued property.
 *
 * Recovery instead must REPLACE per root: for each root the authoritative
 * source provides, drop the local root + its skolemized children in that graph,
 * then insert the source's rows. This mirrors the gossip apply path's per-root
 * delete-then-insert (workspace-handler.ts:1054-1063). Roots the source does
 * NOT provide are left untouched — recovery refreshes what the source has and
 * never deletes data the source merely lacks (no collateral loss).
 *
 * **Apply over the COMPLETE fetched current-state**, not per page: a root must
 * be cleared exactly once. Clearing per page would re-clear a root that spans a
 * page boundary and drop the rows inserted for it on the earlier page — turning
 * the fix back into corruption. Callers accumulate all pages, then apply once.
 */

/** The subset of the triple store this apply needs. */
export interface SwmRecoveryStore {
  insert(quads: Quad[]): Promise<unknown>;
  /** Atomic complete-graph replacement required by graph-scoped recovery. */
  replaceGraph(graph: string, quads: Quad[]): Promise<unknown>;
  deleteByPattern(pattern: { graph: string; subject: string }): Promise<unknown>;
  deleteBySubjectPrefix(graph: string, prefix: string): Promise<unknown>;
  /** Fails when the store does not take these literals, or by default a small one. Leaves nothing. */
  tryToWrite?(literals?: readonly string[]): Promise<void>;
}

export interface SwmRecoveryRoot {
  /** The graph the root's rows live in (base SWM bucket or a per-KA bucket). */
  readonly dataGraph: string;
  /** The root entity (subject). Its skolemized children share the same graph. */
  readonly entity: string;
}

export interface SwmRecoveryApplyResult {
  readonly replacedRoots: number;
  readonly insertedQuads: number;
}

/** Store policy and root-metadata cleanup owned by recovery apply. */
export interface SwmRecoveryMutationRuntimeV1 {
  readonly store: SwmRecoveryStore;
  readonly ensureContextGraph: (contextGraphId: string) => Promise<void>;
  readonly replaceMetaForRoots: (
    contextGraphId: string,
    roots: readonly { readonly entity: string }[],
    metaGraphs: readonly string[],
  ) => Promise<void>;
}

/**
 * Bind the production storage policy used by recovery plans. Target
 * orchestration receives this cohesive apply runtime instead of owning query,
 * cleanup, oversize, cache-invalidation, and atomic-replace mechanics itself.
 */
export function createSwmRecoveryMutationRuntimeV1(params: Readonly<{
  /** Mutations own their projection invalidation at the supplied store boundary. */
  store: TripleStore;
  recordDrops: OversizeGuardHooks['recordDrops'];
  invalidateListContextGraphsCache: () => void;
}>): SwmRecoveryMutationRuntimeV1 {
  const graphManager = new GraphManager(params.store);
  const store: SwmRecoveryStore = {
    insert: async (quads) => {
      // A source's copy of an operation already held here, such as a
      // preserved winner, carries its own publishedAt; the operation keeps one.
      const inserted = await insertKeepingOnePublishedAt(params.store, quads, {
        source: 'agent.swmRecovery', seam: 'swm-recovery', recordDrops: params.recordDrops,
      });
      if (inserted.length > 0) {
        params.invalidateListContextGraphsCache();
      }
    },
    replaceGraph: async (graph, quads) => {
      const replaced = await tryReplaceGraphAtomically(
        params.store,
        graph,
        quads,
        {
          priority: 'background',
          source: 'agent.swmRecovery.graphScopedReplace',
        },
      );
      if (!replaced) {
        throw Object.assign(
          new Error('Graph-scoped SWM recovery requires atomic TripleStore.replaceGraph() support'),
          { code: 'SWM_ATOMIC_REPLACE_UNSUPPORTED' },
        );
      }
      params.invalidateListContextGraphsCache();
    },
    deleteByPattern: (pattern) => params.store.deleteByPattern(pattern, {
      priority: 'background',
      source: 'agent.swmRecovery.deleteByPattern',
    }),
    deleteBySubjectPrefix: (graph, prefix) => params.store.deleteBySubjectPrefix(
      graph,
      prefix,
      {
        priority: 'background',
        source: 'agent.swmRecovery.deleteBySubjectPrefix',
      },
    ),
    ...(params.store.update ? { tryToWrite: (literals) => tryToWrite(params.store, literals) } : {}),
  };

  return Object.freeze({
    store,
    ensureContextGraph: (contextGraphId: string) => (
      graphManager.ensureContextGraph(contextGraphId)
    ),
    replaceMetaForRoots: async (
      contextGraphId: string,
      roots: readonly { readonly entity: string }[],
      metaGraphs: readonly string[],
    ): Promise<void> => {
      const graphs = metaGraphs.length > 0
        ? metaGraphs
        : [contextGraphWorkspaceMetaGraphUri(contextGraphId)];
      const entities = [...new Set(roots.map(({ entity }) => entity))];
      for (const metaGraph of graphs) {
        for (const entity of entities) {
          const operations = await params.store.query(
            `SELECT DISTINCT ?op WHERE { GRAPH <${metaGraph}> { ?op ${ENTITY_PRED_ALT} <${entity}> } }`,
            {
              priority: 'background',
              source: 'agent.swmRecovery.replaceMetaForRoots.findOps',
            },
          );
          if (operations.type !== 'bindings') continue;
          for (const row of operations.bindings) {
            const operation = row['op'];
            if (!operation) continue;
            await params.store.delete(
              [
                {
                  subject: operation,
                  predicate: DKG_ROOT_ENTITY_LEGACY,
                  object: entity,
                  graph: metaGraph,
                },
                {
                  subject: operation,
                  predicate: DKG_ENTITY,
                  object: entity,
                  graph: metaGraph,
                },
              ],
              {
                priority: 'background',
                source: 'agent.swmRecovery.replaceMetaForRoots.deleteLinks',
              },
            );
            const remaining = await params.store.query(
              `SELECT (COUNT(DISTINCT ?r) AS ?c) WHERE { GRAPH <${metaGraph}> { <${operation}> ${ENTITY_PRED_ALT} ?r } }`,
              {
                priority: 'background',
                source: 'agent.swmRecovery.replaceMetaForRoots.countRoots',
              },
            );
            const raw = remaining.type === 'bindings'
              ? remaining.bindings[0]?.['c']
              : undefined;
            const count = raw
              ? Number.parseInt(String(raw).match(/\d+/u)?.[0] ?? '0', 10)
              : 0;
            if (count === 0) {
              await deleteByPatternWithoutCount(
                params.store,
                { graph: metaGraph, subject: operation },
                {
                  priority: 'background',
                  source: 'agent.swmRecovery.replaceMetaForRoots.deleteOp',
                },
              );
            }
          }
        }
      }
    },
  });
}

export type VerifiedSwmRecoveryGraphApply = Readonly<
  | {
    /** Content has not been written and must be replaced by this apply. */
    readonly kind: 'replace';
    readonly descriptor: GraphScopedSwmRecoveryDescriptor;
    readonly replacementQuads: readonly Quad[];
  }
  | {
    /** This invocation already committed the exact graph and its metadata. */
    readonly kind: 'already-replaced';
    readonly descriptor: GraphScopedSwmRecoveryDescriptor;
  }
  | {
    /** Exact content predates this invocation; retain an equivalent local id. */
    readonly kind: 'preserve-equivalent';
    readonly descriptor: GraphScopedSwmRecoveryDescriptor;
  }
  | {
    /** This invocation left it out, because this node publishes the share that it stores. */
    readonly kind: 'left-for-publish';
    readonly descriptor: GraphScopedSwmRecoveryDescriptor;
  }
  | {
    /** This invocation left it out, because this content or a later version is published here. */
    readonly kind: 'published-here';
    readonly descriptor: GraphScopedSwmRecoveryDescriptor;
  }
>;

/** Primary verified inputs for one complete, retryable recovery apply. */
export interface VerifiedSwmRecoveryApplyPlanInput {
  readonly contextGraphId: string;
  readonly rootData: readonly Quad[];
  readonly roots: readonly (SwmRecoveryRoot & { readonly creator: string })[];
  readonly graphAssets: readonly VerifiedSwmRecoveryGraphApply[];
  readonly verifiedMeta: readonly Quad[];
}

const VERIFIED_SWM_RECOVERY_APPLY_PLAN = Symbol('verified-swm-recovery-apply-plan');

/** Canonical immutable plan; only the builder can mint its private brand. */
export type VerifiedSwmRecoveryApplyPlan = Readonly<
  VerifiedSwmRecoveryApplyPlanInput & {
    readonly [VERIFIED_SWM_RECOVERY_APPLY_PLAN]: true;
  }
>;

/**
 * Canonicalize verified recovery inputs without accepting duplicated derived
 * projections. Metadata graphs and ownership partitions are derived by apply.
 */
export function createVerifiedSwmRecoveryApplyPlan(
  input: VerifiedSwmRecoveryApplyPlanInput,
): VerifiedSwmRecoveryApplyPlan {
  return Object.freeze({
    contextGraphId: input.contextGraphId,
    rootData: Object.freeze([...input.rootData]),
    roots: Object.freeze(
      input.roots.map((root) => Object.freeze({ ...root })),
    ),
    graphAssets: Object.freeze([...input.graphAssets]),
    verifiedMeta: Object.freeze([...input.verifiedMeta]),
    [VERIFIED_SWM_RECOVERY_APPLY_PLAN]: true as const,
  });
}

export interface VerifiedSwmRecoveryApplyResult {
  readonly replacedRoots: number;
  readonly replacedGraphs: number;
  /** Assets of which the store holds a later share of the same version, or the published version. */
  readonly keptGraphs: readonly GraphScopedSwmRecoveryDescriptor[];
  /** How many assets are missing here because this node publishes the share that it stores, or because they went meanwhile. */
  readonly leftForPublish: number;
  /** Those assets, when there are any. */
  readonly leftGraphs?: readonly GraphScopedSwmRecoveryDescriptor[];
  readonly insertedRootQuads: number;
  readonly insertedGraphQuads: number;
  readonly insertedMetaQuads: number;
}

/** Every production effect required by a complete verified recovery apply. */
export interface VerifiedSwmRecoveryApplyPorts {
  readonly store: SwmRecoveryStore;
  readonly ensureContextGraph: (contextGraphId: string) => Promise<void>;
  readonly replaceMetaForRoots: (
    roots: readonly { readonly entity: string }[],
    metaGraphs: readonly string[],
  ) => Promise<void>;
  readonly replaceMetaForGraphAssets: (
    assets: readonly GraphScopedSwmRecoveryDescriptor[],
  ) => Promise<void>;
  readonly snapshotMaterializer: SharedMemorySnapshotMaterializer;
  /** Durable negative-completeness boundary for recovered root SWM assets. */
  readonly resolveRootAtomicCompanion?: DurableRootAtomicCompanionResolver;
  readonly ensureOwnedMap: (ownershipKey: string) => Map<string, string>;
}

export interface VerifiedSwmRecoveryGraphAssetApplyResult {
  readonly insertedGraphQuads: number;
  readonly withholdRows: readonly Quad[];
  /** The store holds a later share of the same version, so nothing was replaced. */
  readonly keptLaterShare?: true;
  /** Missing here: this node publishes the share that it stores, or what an earlier step found here is gone. */
  readonly leftForPublish?: true;
  /** Published here with this content, or in a later version, so none of its rows is stored. */
  readonly publishedHere?: true;
  /** The head names an operation that this node had stored for the same share. */
  readonly keptIdentity?: true;
}

/** Whether the asset's rows, all but the withheld ones, went into the store under the asset's lock. Else its head is another share's. */
export const wroteGraphAssetRows = ({ withholdRows, keptIdentity }: VerifiedSwmRecoveryGraphAssetApplyResult): boolean =>
  withholdRows.length === 0 || keptIdentity === true;

const SKOLEM_CHILD_INFIX = '/.well-known/genid/';

/**
 * Replace-apply the verified current state of a CG's `_shared_memory` from an
 * authoritative source. The delete/delete/insert sequence is intentionally
 * convergent rather than transactional: a rejected store call may leave an
 * earlier effect durable, and retrying the same verified input completes the
 * replacement safely. `verifiedData` is the FULL fetched state (all pages,
 * already verified + subject-validated upstream, so every subject is a listed
 * root or a skolemized child of one). `roots` is the set of root entities the
 * source provided (the sync verifier's `entityCreators`).
 */
export async function applySwmRecovery(params: {
  readonly store: SwmRecoveryStore;
  readonly verifiedData: readonly Quad[];
  readonly roots: readonly SwmRecoveryRoot[];
  readonly executionBoundary?: RecoveryExecutionAdmission;
}): Promise<SwmRecoveryApplyResult> {
  const apply = async (): Promise<SwmRecoveryApplyResult> => {
    // A text that the store can't take has to fail before the held copies go.
    const doubtful = literalsNotEveryStoreTakes(params.verifiedData);
    if (doubtful.length > 0) await params.store.tryToWrite?.(doubtful);

    // Clear each (graph, root) exactly once — root rows + its skolemized children.
    const cleared = new Set<string>();
    for (const { dataGraph, entity } of params.roots) {
      const key = `${dataGraph}\u0000${entity}`;
      if (cleared.has(key)) continue;
      cleared.add(key);
      await deleteByPatternWithoutCount(
        params.store,
        { graph: dataGraph, subject: entity },
      );
      await params.store.deleteBySubjectPrefix(
        dataGraph,
        `${entity}${SKOLEM_CHILD_INFIX}`,
      );
    }

    if (params.verifiedData.length > 0) {
      await params.store.insert([...params.verifiedData]);
    }

    return { replacedRoots: cleared.size, insertedQuads: params.verifiedData.length };
  };

  // Authority is checked once before the sequence starts. Revocation after
  // admission does not interrupt it, but a store failure can leave a partial
  // replacement; the delete/delete/insert sequence above is safe to retry.
  return params.executionBoundary?.admitAsyncMutation(apply) ?? apply();
}

/**
 * Canonical exact-asset mutation primitive shared by incremental snapshot
 * commits and the final recovery plan. It owns graph replacement, witness
 * invalidation, stored-identity preservation, and active-head cleanup.
 */
export async function applyVerifiedSwmRecoveryGraphAsset(params: Readonly<{
  contextGraphId: string;
  asset: VerifiedSwmRecoveryGraphApply;
  ports: Pick<
    VerifiedSwmRecoveryApplyPorts,
    | 'store'
    | 'replaceMetaForGraphAssets'
    | 'snapshotMaterializer'
    | 'resolveRootAtomicCompanion'
  >;
  /** The verified ones among the asset's rows. Without them all of its rows are verified. */
  metadata?: readonly Quad[];
}>): Promise<VerifiedSwmRecoveryGraphAssetApplyResult> {
  const { asset, ports } = params;
  const { descriptor } = asset;
  const left = (): VerifiedSwmRecoveryGraphAssetApplyResult => ({
    leftForPublish: true,
    insertedGraphQuads: 0,
    withholdRows: descriptor.metadataQuads.filter((quad) => quad.subject === descriptor.headSubject),
  });
  const publishedHere = (): VerifiedSwmRecoveryGraphAssetApplyResult => ({ publishedHere: true, insertedGraphQuads: 0, withholdRows: descriptor.metadataQuads });
  if (asset.kind === 'left-for-publish') return left();
  if (asset.kind === 'published-here') return publishedHere();
  // The rows go in under the lock as well: a live share that lands after it brings its own.
  const headRows = canonicalizeGraphScopedSwmHeadRows({ metaQuads: params.metadata ?? descriptor.metadataQuads, descriptors: [descriptor] });
  const insertRows = async (rows: readonly Quad[]): Promise<void> => { if (rows.length > 0) await ports.store.insert([...rows]); };
  return ports.snapshotMaterializer.withKaWriteLock(
    params.contextGraphId,
    descriptor.subGraphName,
    descriptor.kaUal,
    async () => {
      // The recovery-level CG lock elects one provider, but live gossip uses
      // this canonical per-KA lock. Re-read ordering only after acquiring it;
      // otherwise a queued recovery can overwrite a newer live generation.
      const storedHead = await ports.snapshotMaterializer.readStoredHead(descriptor);
      if (storedHead.version !== null) {
        try {
          // A genuinely newer live share has a different operation identity
          // and must win this race. The same operation id cannot legitimately
          // certify two assertion versions, though: that shape is a corrupt
          // head row which the canonical metadata replacement must heal. In
          // particular, do not let a drifted higher version turn the race
          // guard into an id-equal fast path that preserves bad metadata.
          if (
            BigInt(storedHead.version) > BigInt(descriptor.assertionVersion)
            && storedHead.shareOperationId !== descriptor.shareOperationId
          ) {
            return {
              insertedGraphQuads: 0,
              withholdRows: descriptor.metadataQuads.filter(
                (quad) => quad.subject === descriptor.headSubject,
              ),
            };
          }
        } catch {
          // A replace carries different content, so an unparseable local
          // version leaves its ordering unknowable and must fail closed.
          // Preserve-equivalent already proved the assertion bytes identical;
          // it may continue solely to replace the corrupt head metadata with
          // the descriptor's canonical rows.
          if (asset.kind === 'replace') {
            return {
              insertedGraphQuads: 0,
              withholdRows: descriptor.metadataQuads.filter(
                (quad) => quad.subject === descriptor.headSubject,
              ),
            };
          }
        }
      }

      if (await laterShareOfSameVersionIsHeld(storedHead, descriptor,
        () => ports.snapshotMaterializer.isNewerStoredHeadMaterialized(params.contextGraphId, descriptor))) {
        return {
          keptLaterShare: true,
          insertedGraphQuads: 0,
          withholdRows: descriptor.metadataQuads.filter((quad) => quad.subject === descriptor.headSubject),
        };
      }

      if (laterVersionIsPublished(storedHead, descriptor)
        || (asset.kind === 'replace' && storedHead.published
          && await ports.snapshotMaterializer.isPublishedContent(storedHead, descriptor, asset.replacementQuads))) return publishedHere();

      // An earlier step took the asset as here: this round, or one before it, which can also have left it out. Nothing is
      // written for one that is not. The head tells of most, but a publication can clear the content and leave the head.
      // Without a head as well: the clean-up can have removed the asset since. Content that is still here gets its rows.
      if (asset.kind !== 'replace'
        && (storedHead.published?.version === BigInt(descriptor.assertionVersion)
          || storedHead.shareOperationId !== descriptor.shareOperationId)
        && !await ports.snapshotMaterializer.isGraphAssetMaterialized(descriptor)) {
        return storedHead.published && await ports.snapshotMaterializer.isPublishedContent(storedHead, descriptor) ? publishedHere()
          : { ...left(), withholdRows: descriptor.metadataQuads };
      }

      if (asset.kind === 'replace') {
        if (await publishKeepsStoredHead(ports.snapshotMaterializer, params.contextGraphId, storedHead, descriptor)) return left();
        const companion = descriptor.subGraphName === undefined
          ? ports.resolveRootAtomicCompanion?.(Object.freeze({
              contextGraphId: params.contextGraphId,
              kaUal: descriptor.kaUal,
              assertionVersion: descriptor.assertionVersion,
              shareOperationId: descriptor.shareOperationId,
            }))
          : undefined;
        if (companion === undefined) {
          await ports.store.replaceGraph(
            descriptor.assertionGraph,
            [...asset.replacementQuads],
          );
          await invalidateSwmMaterializationWitness(
            ports.store,
            descriptor.assertionGraph,
            { source: 'agent.swmRecovery.witnessInvalidate' },
          ).catch(() => {});
        } else {
          await ports.snapshotMaterializer.replaceGraphWithAtomicCompanion(
            descriptor.assertionGraph,
            [...asset.replacementQuads],
            companion,
          );
        }
      }

      if (asset.kind === 'preserve-equivalent') {
        if (
          descriptor.subGraphName === undefined
          && ports.resolveRootAtomicCompanion !== undefined
        ) {
          const exactStoredGraph = await ports.snapshotMaterializer
            .readExactMaterializedGraph(descriptor);
          if (exactStoredGraph === null) {
            throw new Error(
              `stored root recovery asset ${descriptor.kaUal} changed before boundary commit`,
            );
          }
          const companion = ports.resolveRootAtomicCompanion(Object.freeze({
            contextGraphId: params.contextGraphId,
            kaUal: descriptor.kaUal,
            assertionVersion: descriptor.assertionVersion,
            shareOperationId: descriptor.shareOperationId,
          }));
          if (companion !== undefined) {
            await ports.snapshotMaterializer.replaceGraphWithAtomicCompanion(
              descriptor.assertionGraph,
              exactStoredGraph,
              companion,
            );
          }
        }

      }

      // Also at the end of a round that has kept the identity in an earlier step.
      if (asset.kind !== 'replace') {
        // This is the locked form of preserveStoredIdentityForSkippedAsset.
        // Calling that convenience method here would reacquire the same key
        // and deadlock; its component capabilities explicitly require the
        // caller to hold this lock.
        let sameVersion = false;
        if (
          !storedHead.needsRepair
          && storedHead.version !== null
          && storedHead.shareOperationId !== null
        ) {
          try {
            sameVersion = BigInt(storedHead.version) === BigInt(descriptor.assertionVersion);
          } catch {
            sameVersion = false;
          }
        }
        if (
          sameVersion
          && storedHead.shareOperationId !== descriptor.shareOperationId
        ) {
          const selected = await ports.snapshotMaterializer.selectRepairIdentity(
            params.contextGraphId,
            descriptor,
          );
          if (selected !== null) {
            const withheld = new Set(selected.withholdRows.map(canonicalQuadKey));
            const rows = headRows.map((row) => withheld.has(canonicalQuadKey(row)) ? { ...row, object: JSON.stringify(selected.winnerShareOperationId) } : row);
            if (!await ports.snapshotMaterializer.holdsHeadRows(descriptor, rows)) {
              await ports.snapshotMaterializer.repairHeadPreservingIdentity(
                params.contextGraphId,
                descriptor,
                selected.winnerShareOperationId,
              );
              await insertRows(rows);
            }
            return {
              keptIdentity: true,
              insertedGraphQuads: descriptor.publicQuadsCount,
              withholdRows: selected.withholdRows,
            };
          }
          // The same public content, with another private part or other access settings.
          if (await publishKeepsStoredHead(ports.snapshotMaterializer, params.contextGraphId, storedHead, descriptor)) return left();
        }
      }

      if (asset.kind === 'replace' || storedHead.needsRepair || storedHead.version !== descriptor.assertionVersion
        || storedHead.shareOperationId !== descriptor.shareOperationId || !await ports.snapshotMaterializer.holdsHeadRows(descriptor, headRows)) {
        await ports.replaceMetaForGraphAssets([descriptor]);
        await insertRows(headRows);
      }
      return {
        insertedGraphQuads: asset.kind === 'replace'
          ? asset.replacementQuads.length
          : descriptor.publicQuadsCount,
        withholdRows: [],
      };
    },
  );
}

/**
 * Apply one fully verified recovery plan as a sequence of independently
 * durable, convergent steps. This is not a storage transaction: if a backend
 * rejects after committing a mutation, earlier effects are not rolled back.
 * Replaying the exact immutable plan resumes safely because context creation,
 * root/graph/meta replacement, RDF insertion and ownership initialization are
 * idempotent for the same verified input.
 *
 * Authority is checked exactly once before the sequence begins. Once admitted,
 * it drains without further lease checks so revocation cannot deliberately
 * strand a root between delete and insert; backend failures are recovered by
 * retrying the same plan.
 */
export async function applyVerifiedSwmRecoveryPlan(params: Readonly<{
  plan: VerifiedSwmRecoveryApplyPlan;
  ports: VerifiedSwmRecoveryApplyPorts;
  executionBoundary: RecoveryExecutionAdmission;
  /** Undefined for a share that the store did not take, which the round leaves out. Without it such a failure ends the plan. */
  unlessRefused?: <T>(descriptor: GraphScopedSwmRecoveryDescriptor, write: () => Promise<T>) => Promise<T | undefined>;
}>): Promise<VerifiedSwmRecoveryApplyResult> {
  const { plan, ports } = params;
  const unlessRefused = params.unlessRefused ?? ((_descriptor, write) => write());
  return params.executionBoundary.admitAsyncMutation(async () => {
    await ports.ensureContextGraph(plan.contextGraphId);

    const roots = await applySwmRecovery({
      store: ports.store,
      verifiedData: plan.rootData,
      roots: plan.roots,
    });

    let replacedGraphs = 0;
    const keptGraphs: GraphScopedSwmRecoveryDescriptor[] = [];
    const leftGraphs: GraphScopedSwmRecoveryDescriptor[] = [];
    let insertedGraphQuads = 0;
    const preservedWithholdRows: Quad[] = [];
    const verifiedKeys = new Set(plan.verifiedMeta.map(canonicalQuadKey));
    const writtenKeys = new Set<string>();
    for (const asset of plan.graphAssets) {
      const metadata = asset.descriptor.metadataQuads.filter((row) => verifiedKeys.has(canonicalQuadKey(row)));
      const applied = await unlessRefused(asset.descriptor, () => applyVerifiedSwmRecoveryGraphAsset({
        contextGraphId: plan.contextGraphId,
        asset,
        ports,
        metadata,
      }));
      if (applied === undefined) {
        preservedWithholdRows.push(...asset.descriptor.metadataQuads);
        continue;
      }
      if (wroteGraphAssetRows(applied)) for (const row of metadata) writtenKeys.add(canonicalQuadKey(row));
      if (applied.leftForPublish) leftGraphs.push(asset.descriptor);
      else if (applied.keptLaterShare || applied.publishedHere) keptGraphs.push(asset.descriptor);
      else replacedGraphs += 1;
      insertedGraphQuads += applied.insertedGraphQuads;
      preservedWithholdRows.push(...applied.withholdRows);
    }

    if (plan.roots.length > 0) {
      const rootMetaGraphs = [
        ...new Set(plan.verifiedMeta.map((quad) => quad.graph)),
      ];
      await ports.replaceMetaForRoots(plan.roots, rootMetaGraphs);
    }

    let insertedMetaQuads = 0;
    if (plan.verifiedMeta.length > 0) {
      const preservedHeadIdRowKeys = new Set(
        preservedWithholdRows.map(canonicalQuadKey),
      );
      const canonicalMeta = canonicalizeGraphScopedSwmHeadRows({
        metaQuads: plan.verifiedMeta,
        descriptors: plan.graphAssets.map(({ descriptor }) => descriptor),
      });
      const insertableMeta = preservedHeadIdRowKeys.size === 0
        ? canonicalMeta
        : canonicalMeta.filter(
          (quad) => !preservedHeadIdRowKeys.has(canonicalQuadKey(quad)),
        );
      const unwrittenMeta = insertableMeta.filter((row) => !writtenKeys.has(canonicalQuadKey(row)));
      if (unwrittenMeta.length > 0) await ports.store.insert(unwrittenMeta);
      insertedMetaQuads = insertableMeta.length;
    }

    for (const { dataGraph, entity, creator } of plan.roots) {
      const ownershipKey = sharedMemoryOwnershipKeyFromGraph(
        plan.contextGraphId,
        dataGraph,
      );
      if (ownershipKey === undefined) continue;
      const ownedMap = ports.ensureOwnedMap(ownershipKey);
      if (!ownedMap.has(entity)) ownedMap.set(entity, creator);
    }

    return {
      replacedRoots: roots.replacedRoots,
      replacedGraphs,
      keptGraphs,
      leftForPublish: leftGraphs.length,
      ...(leftGraphs.length === 0 ? {} : { leftGraphs }),
      insertedRootQuads: roots.insertedQuads,
      insertedGraphQuads,
      insertedMetaQuads,
    };
  });
}
