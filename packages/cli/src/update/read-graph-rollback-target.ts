/**
 * A node keeps read graphs only where the release it would roll back to recognizes them (OT-RFC-74). A release that recognizes read graphs hides their
 * partition, refuses writes into it, marks them all dirty when it starts without maintaining them, and drops them on its own rollback. An older release would
 * read and write them as ordinary graphs. So the daemon refuses `query.readGraphs` other than `off` while its rollback target is older.
 *
 * The rollback target is what `dkg rollback` and the automatic rollback activate: the other blue-green slot on a Core, the version recorded in
 * `previous-version` on an Edge. Without one there is nothing to roll back to, and nothing is refused.
 */
import { keepsAnyReadGraph } from '@origintrail-official/dkg-storage';
import { QueryConfigError, resolveQueryConfig, type ResolvedQueryConfig } from '../read-graphs-config.js';
import { compareSemver } from './npm-registry.js';
import { readRollbackTarget } from './rollback-target.js';

/** The first release that recognizes read graphs. A prerelease counts as older than its release. */
export const READ_GRAPHS_FIRST_RECOGNIZING_RELEASE = '10.1.1';

export type ReadGraphRollbackTarget =
  | { readonly kind: 'none' }
  | {
    readonly kind: 'release';
    /** Where the target is recorded, for messages. */
    readonly source: string;
    /** `null` when the version cannot be read. */
    readonly version: string | null;
    readonly readGraphPartition?: unknown;
  };

/** What a rollback would activate on this node, or `none` when `dkg rollback` has nothing to roll back to. */
export async function readGraphRollbackTarget(role: 'core' | 'edge'): Promise<ReadGraphRollbackTarget> {
  const target = await readRollbackTarget(role);
  return target.kind === 'none' ? { kind: 'none' } : {
    kind: 'release', source: target.source, version: target.version,
    readGraphPartition: target.kind === 'core' ? target.readGraphPartition : undefined,
  };
}

/** Whether a rollback target recognizes read graphs. A version that cannot be read or compared does not. */
export function rollbackTargetRecognizesReadGraphs(target: ReadGraphRollbackTarget): boolean {
  if (target.kind === 'none') return true;
  if (target.readGraphPartition !== undefined) return target.readGraphPartition === 1;
  if (target.version === null) return false;
  const order = compareSemver(target.version, READ_GRAPHS_FIRST_RECOGNIZING_RELEASE);
  return !Number.isNaN(order) && order >= 0;
}

/**
 * The start-up check: throws a `QueryConfigError` naming `query.readGraphs` when the settings keep a read graph and the rollback target does not recognize
 * read graphs.
 */
export async function assertRollbackTargetRecognizesReadGraphs(config: ResolvedQueryConfig, role: 'core' | 'edge'): Promise<void> {
  if (!keepsAnyReadGraph(config.readGraphs)) return;
  const target = await readGraphRollbackTarget(role);
  if (target.kind === 'none' || rollbackTargetRecognizesReadGraphs(target)) return;
  throw new QueryConfigError([{
    key: 'query.readGraphs',
    message: `must be "off" while the rollback target (${target.source}: ${target.version ?? 'version unknown'}) `
      + (target.readGraphPartition !== undefined
        ? 'does not declare read-graph partition capability version 1'
        : `is older than ${READ_GRAPHS_FIRST_RECOGNIZING_RELEASE}, the first release that recognizes read graphs`),
  }]);
}

/**
 * The daemon's boot check of the `query` settings. A node that starts from a
 * public checkpoint gets its store from the checkpoint, which keeps no read
 * graphs, so settings that keep one are refused there; elsewhere the rollback
 * target must recognize read graphs.
 */
export async function assertQueryConfigFitsNode(config: ResolvedQueryConfig, role: 'core' | 'edge', checkpoint: boolean): Promise<void> {
  if (checkpoint && keepsAnyReadGraph(config.readGraphs)) {
    throw new QueryConfigError([{
      key: 'query.readGraphs',
      message: 'must be "off" on a node that starts from a public checkpoint, whose store the checkpoint builds',
    }]);
  }
  await assertRollbackTargetRecognizesReadGraphs(config, role);
}

/**
 * The `dkg start` form, before a detached daemon could hide a problem: resolve the `query` section and check the rollback target, log every offending key and
 * stop the start. Returns the resolved settings when they are accepted.
 */
export async function resolveQueryConfigOrExit(
  config: { readonly query?: unknown; readonly nodeRole?: 'core' | 'edge' },
  log: (message: string) => void,
): Promise<ResolvedQueryConfig> {
  try {
    const resolved = resolveQueryConfig(config.query);
    await assertRollbackTargetRecognizesReadGraphs(resolved, config.nodeRole ?? 'edge');
    return resolved;
  } catch (error) {
    if (!(error instanceof QueryConfigError)) throw error;
    log(`[QUERY-CONFIG] ${error.issues.length} validation error(s) - refusing to start.`);
    for (const issue of error.issues) log(`  ${issue.key}: ${issue.message}`);
    return process.exit(1);
  }
}
