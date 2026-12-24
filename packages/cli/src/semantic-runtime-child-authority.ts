import { programBindingFor } from './semantic-runtime-configuration.js';
import type { SemanticProgramBinding, SemanticRuntimeConfig } from '@origintrail-official/dkg-semantic-runtime';
import { programBindingDigest } from './semantic-runtime-program-bindings.js';
import { SemanticProgramError } from './semantic-runtime-types.js';

/** Child Programs nest at most this many levels under the one a caller invokes, as the Graph Computer runs them. */
export const MAX_PROGRAM_COMPOSITION_DEPTH = 8;

/** A child Program as an approval pins it: its graph and operation, its Program, and the digest of its approval. */
export type PinnedChild = NonNullable<SemanticProgramBinding['typescript']>['children'][number];

const keyOf = (graph: string, operation: string) => `${graph}\0${operation}`;

/** A pin as the walk reaches it (`walkPinnedApprovals`). */
export interface ReachedPin<N> {
  /** The approval that pins it. */
  parent: SemanticProgramBinding;
  pin: PinnedChild;
  /** The approval of the pin's graph and operation, if there is one. */
  approval: SemanticProgramBinding | undefined;
  /** Whether that approval is the one pinned: its digest is the pin's. Read only when asked, then kept. */
  pinned(): boolean;
  /** The approvals above it, by graph and operation, the root's first: as many as the levels above it. */
  ancestors: readonly string[];
  /** What its approval gave when the walk reached it before, on another path. */
  walked?: { result: N };
}

/** What a walk asks of the approvals and pins it reaches. A refusal returned ends the walk. */
export interface PinnedApprovalVisitor<N, R> {
  /** An approval reached for the first time, the root first, before its pins. */
  enter?(approval: SemanticProgramBinding): R | undefined;
  /** A pin, each time the walk reaches it. Unless refused, an approval reached for the first time is walked next. */
  reach(reached: ReachedPin<N>): R | undefined;
  /** An approval whose pins were all reached: what it gives each approval that pins it. */
  leave(approval: SemanticProgramBinding, children: ReadonlyArray<{ pin: PinnedChild; approval: SemanticProgramBinding; result: N }>): N;
}

/**
 * The walk of the approvals a root pins, and of theirs in turn: depth first, in pin order, each pin each time it is
 * reached, and each approval's own pins once, the first time it is reached. The walk decides nothing: its visitor
 * checks each approval and pin, in its own order, and ends the walk by a refusal or a throw. Pins are by digest, so no
 * approval pins one above it; how deep the tree may nest is the visitor's to check.
 * Managed catalogs supply an indexed resolver; callers with a standalone approval list may pass that list.
 */
export function walkPinnedApprovals<N, R>(
  bindings: readonly SemanticProgramBinding[] | ((graph: string, operation: string) => SemanticProgramBinding | undefined) | undefined,
  root: SemanticProgramBinding,
  visitor: PinnedApprovalVisitor<N, R>,
): { result: N } | { refused: R } {
  const walked = new Map<string, N>();
  const walk = (approval: SemanticProgramBinding, ancestors: readonly string[]): { result: N } | { refused: R } => {
    const refused = visitor.enter?.(approval);
    if (refused !== undefined) return { refused };
    const children: Array<{ pin: PinnedChild; approval: SemanticProgramBinding; result: N }> = [];
    for (const pin of approval.typescript?.children ?? []) {
      const key = keyOf(pin.contextGraphId, pin.operationIri);
      const child = typeof bindings === 'function'
        ? bindings(pin.contextGraphId, pin.operationIri)
        : bindings?.find(item => item.contextGraphId === pin.contextGraphId && item.operationIri === pin.operationIri);
      let isPinned: boolean | undefined;
      const pinned = () => (isPinned ??= child !== undefined && programBindingDigest(child) === pin.bindingDigest);
      const before = walked.has(key) ? { result: walked.get(key) as N } : undefined;
      const stop = visitor.reach({ parent: approval, pin, approval: child, pinned, ancestors, ...(before ? { walked: before } : {}) });
      if (stop !== undefined) return { refused: stop };
      if (!child || !pinned()) throw new Error(`${pin.operationIri} is not approved as pinned, and its pin was not refused`);
      if (!before) {
        const below = walk(child, [...ancestors, key]);
        if ('refused' in below) return below;
        walked.set(key, below.result);
      }
      children.push({ pin, approval: child, result: walked.get(key) as N });
    }
    return { result: visitor.leave(approval, children) };
  };
  return walk(root, [keyOf(root.contextGraphId, root.operationIri)]);
}

/** Both guest execution and delegated callbacks require the original caller's
 * complete pinned approval tree, including children that are only declared.
 */
export function assertChildApprovalsAuthorized(binding: SemanticProgramBinding, config: SemanticRuntimeConfig, caller: string): void {
  walkPinnedApprovals<void, never>((graph, operation) => programBindingFor(config, graph, operation), binding, {
    reach({ pin, approval: child, pinned, ancestors }) {
      if (ancestors.includes(keyOf(pin.contextGraphId, pin.operationIri)) || ancestors.length >= MAX_PROGRAM_COMPOSITION_DEPTH)
        throw new SemanticProgramError('PROGRAM_COMPOSITION_LIMIT', 'Program grants are cyclic or too deep', 403);
      if (!child?.enabled || !pinned()
        || !child.allowedCallerAgentAddresses.some(address => address.toLowerCase() === caller.toLowerCase()))
        throw new SemanticProgramError('PROGRAM_CHILD_FORBIDDEN', 'A child grant changed or does not authorize the original caller', 403);
      return undefined;
    },
    leave: () => undefined,
  });
}
