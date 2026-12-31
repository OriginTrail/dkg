// SPDX-License-Identifier: Apache-2.0
/**
 * The walk of the approvals an approval pins, shared by the Graph Computer's
 * own check of a caller's approval tree and the operations gate of the
 * marketplace: the order it reaches pins in, that each approval's own pins are
 * walked once, that it reads an approval's digest only when asked, and that it
 * decides nothing itself. Then the Graph Computer's check on it: why a tree is
 * refused, and in which order its checks are made.
 */
import { describe, expect, it, vi } from 'vitest';
import { SemanticRuntimeStore, type SemanticRuntimeConfig, type SemanticProgramBinding } from '@origintrail-official/dkg-semantic-runtime';
import {
  MAX_PROGRAM_COMPOSITION_DEPTH,
  assertChildApprovalsAuthorized,
  walkPinnedApprovals,
  type PinnedChild,
  type ReachedPin,
} from '../src/semantic-runtime-child-authority.js';
import { SemanticProgramConfiguration } from '../src/semantic-runtime-configuration.js';
import { programBindingDigest } from '../src/semantic-runtime-program-bindings.js';

const CALLER = '0x1111111111111111111111111111111111111111';
const OTHER = '0x2222222222222222222222222222222222222222';
const GRAPH = 'cg-programs';

/** The approval of operation `name`, run by `CALLER`, who may call it, pinning `children` as they are approved. */
function approval(name: string, children: SemanticProgramBinding[] = [], over: Partial<SemanticProgramBinding> = {}): SemanticProgramBinding {
  return {
    operationIri: `urn:example:operation:${name}`, contextGraphId: GRAPH, enabled: true,
    allowedCallerAgentAddresses: [CALLER], executorAgentAddress: CALLER,
    program: { contextGraphId: GRAPH, programIri: `urn:example:program:${name}`, programLayer: 'vm', authorAgentAddress: CALLER, sourceHash: 'ab'.repeat(32) },
    typescript: { children: children.map(pinOf), maxCalls: 4, maxConcurrency: 1, timeoutMs: 5_000 },
    ...over,
  };
}
const pinOf = (child: SemanticProgramBinding): PinnedChild =>
  ({ contextGraphId: child.contextGraphId, operationIri: child.operationIri, programIri: child.program.programIri, bindingDigest: programBindingDigest(child) });
const nameOf = (binding: SemanticProgramBinding | undefined) => binding?.operationIri.replace('urn:example:operation:', '');
const keyOf = (binding: SemanticProgramBinding) => `${binding.contextGraphId}\0${binding.operationIri}`;

/** `name` calling `child`, ..., down a chain of `length` approvals: the first of them, and all of them. */
function chain(name: string, length: number): SemanticProgramBinding[] {
  const approvals = [approval(`${name}-${length}`)];
  for (let n = length - 1; n >= 1; n--) approvals.unshift(approval(`${name}-${n}`, [approvals[0]!]));
  return approvals;
}

describe('the walk of pinned approvals', () => {
  it('reaches pins depth first, in pin order, each time, and walks the pins of each approval once', () => {
    const shared = approval('shared');
    const middle = approval('middle', [shared]);
    const root = approval('root', [middle, shared]);
    const steps: string[] = [];
    const walk = walkPinnedApprovals<string, never>([root, middle, shared], root, {
      enter: (a) => { steps.push(`enter ${nameOf(a)}`); return undefined; },
      reach: ({ parent, approval: child, ancestors, walked }) => {
        steps.push(`reach ${nameOf(parent)} -> ${nameOf(child)} at ${ancestors.length}${walked ? ` again (${walked.result})` : ''}`);
        return undefined;
      },
      leave: (a, children) => `${nameOf(a)}(${children.map((c) => c.result).join(',')})`,
    });
    expect(walk).toEqual({ result: 'root(middle(shared()),shared())' });
    expect(steps).toEqual([
      'enter root',
      'reach root -> middle at 1',
      'enter middle',
      'reach middle -> shared at 2',
      'enter shared',
      'reach root -> shared at 1 again (shared())',
    ]);
  });

  it('gives each pin its approval and the approvals above it, and reads the digest only when asked', () => {
    const child = approval('child');
    const changed = { ...child, authorizationRevision: 2 };
    const root = approval('root', [child]);
    const reached: Array<ReachedPin<void>> = [];
    walkPinnedApprovals<void, never>([root, child], root, { reach: (r) => { reached.push(r); return undefined; }, leave: () => undefined });
    expect(reached).toHaveLength(1);
    expect(reached[0]).toMatchObject({ parent: root, pin: pinOf(child), approval: child, ancestors: [keyOf(root)] });
    expect(reached[0]!.pinned()).toBe(true);
    // Approved again with a change: the approval of its graph and operation, but not the one pinned.
    const stale = walkPinnedApprovals<void, string>([root, changed], root, {
      reach: ({ approval: found, pinned }) => (found === changed && !pinned() ? 'not as pinned' : undefined),
      leave: () => undefined,
    });
    expect(stale).toEqual({ refused: 'not as pinned' });
    // No digest can be taken of this one: refused before its digest is asked for, nothing throws.
    const undigestable = { ...child, authorizationRevision: undefined };
    expect(() => programBindingDigest(undigestable)).toThrow();
    expect(walkPinnedApprovals<void, string>([root, undigestable], root, {
      reach: ({ approval: found }) => (found === undigestable ? 'refused first' : undefined),
      leave: () => undefined,
    })).toEqual({ refused: 'refused first' });
  });

  it('ends at the first refusal, of an approval or of a pin, and goes no further', () => {
    const [second, first] = [approval('second'), approval('first')];
    const root = approval('root', [first, second]);
    const steps: string[] = [];
    const visitor = (refuse: string) => ({
      enter: (a: SemanticProgramBinding) => { steps.push(`enter ${nameOf(a)}`); return nameOf(a) === refuse ? `${refuse} entered` : undefined; },
      reach: ({ approval: child }: ReachedPin<void>) => { steps.push(`reach ${nameOf(child)}`); return nameOf(child) === refuse ? `${refuse} reached` : undefined; },
      leave: () => undefined,
    });
    expect(walkPinnedApprovals([root, first, second], root, visitor('first'))).toEqual({ refused: 'first reached' });
    expect(steps).toEqual(['enter root', 'reach first']);
    steps.length = 0;
    expect(walkPinnedApprovals([root, first, second], root, visitor('root'))).toEqual({ refused: 'root entered' });
    expect(steps).toEqual(['enter root']);
  });

  it('never walks on to an approval that is not as pinned, even when its visitor does not refuse it', () => {
    const child = approval('child');
    const root = approval('root', [child]);
    const pass = { reach: () => undefined, leave: () => undefined };
    expect(() => walkPinnedApprovals<void, never>([root], root, pass)).toThrow(/is not approved as pinned/);
    expect(() => walkPinnedApprovals<void, never>([root, { ...child, enabled: false }], root, pass)).toThrow(/is not approved as pinned/);
  });
});

describe("the Graph Computer's check of a caller's approval tree", () => {
  const check = (root: SemanticProgramBinding, approvals: SemanticProgramBinding[], caller = CALLER) =>
    () => assertChildApprovalsAuthorized(root, { programBindings: approvals }, caller);

  it('passes a tree each of whose children is approved as pinned, in force, and lets the caller call it', () => {
    const [grandchild] = [approval('grandchild')];
    const child = approval('child', [grandchild]);
    const root = approval('root', [child]);
    expect(check(root, [root, child, grandchild])).not.toThrow();
    // Addresses match whatever their case.
    expect(check(root, [root, child, grandchild], CALLER.toUpperCase().replace('0X', '0x'))).not.toThrow();
    expect(check(approval('alone'), [])).not.toThrow();
  });

  it('checks managed children through the index and observes revocation without scanning the catalog', () => {
    const grandchild = approval('grandchild');
    const child = approval('child', [grandchild]);
    const root = approval('root', [child]);
    const config: SemanticRuntimeConfig = { programBindings: [root, child, grandchild] };
    const store = new SemanticRuntimeStore(':memory:');
    try {
      const manager = new SemanticProgramConfiguration(store, config);
      const scan = vi.spyOn(config.programBindings!, 'find').mockImplementation(() => { throw new Error('catalog scan'); });
      try {
        expect(() => assertChildApprovalsAuthorized(root, config, CALLER)).not.toThrow();
        manager.write('binding', GRAPH, grandchild.operationIri, { ...grandchild, enabled: false }, 0, CALLER);
        expect(() => assertChildApprovalsAuthorized(root, config, CALLER))
          .toThrow(expect.objectContaining({ code: 'PROGRAM_CHILD_FORBIDDEN' }));
        expect(scan).not.toHaveBeenCalled();
      } finally { scan.mockRestore(); }
    } finally { store.close(); }
  });

  // A child two levels down, pinned as `over` approves it, and approved now as `now` has it.
  const as = (binding: SemanticProgramBinding) => [binding];
  it.each([
    ['is not approved', {}, () => []],
    ['is not in force', { enabled: false }, as],
    ['was approved again since it was pinned', {}, (binding: SemanticProgramBinding) => [{ ...binding, authorizationRevision: 2 }]],
    ['does not let the caller call it', { allowedCallerAgentAddresses: [OTHER] }, as],
  ])('refuses a tree with a child, only declared two levels down, that %s', (_why, over: Partial<SemanticProgramBinding>, now: (binding: SemanticProgramBinding) => SemanticProgramBinding[]) => {
    const grandchild = approval('grandchild', [], over);
    const child = approval('child', [grandchild]);
    const root = approval('root', [child]);
    expect(check(root, [root, child, ...now(grandchild)])).toThrow(expect.objectContaining({ code: 'PROGRAM_CHILD_FORBIDDEN', status: 403 }));
  });

  it(`refuses children nested over ${MAX_PROGRAM_COMPOSITION_DEPTH} levels below the caller's, before it looks at them`, () => {
    const deepest = chain('c', MAX_PROGRAM_COMPOSITION_DEPTH + 1);
    expect(check(deepest[0]!, deepest)).toThrow(expect.objectContaining({ code: 'PROGRAM_COMPOSITION_LIMIT', status: 403 }));
    const deepEnough = chain('d', MAX_PROGRAM_COMPOSITION_DEPTH);
    expect(check(deepEnough[0]!, deepEnough)).not.toThrow();
    // Too deep, and not approved either: too deep is said first.
    expect(check(deepest[0]!, deepest.slice(0, -1))).toThrow(expect.objectContaining({ code: 'PROGRAM_COMPOSITION_LIMIT' }));
  });

  it('checks a child each time it is pinned, and walks its own pins once, from where it is first reached', () => {
    // `s-1` heads a chain of 6, pinned by the root and by an operation two levels down: its last is 6 levels below the
    // root one way, 8 the other.
    const tail = chain('s', 6);
    const via2 = approval('via-2', [tail[0]!]);
    const via1 = approval('via-1', [via2]);
    const approvals = [tail[0]!, via1, via2, ...tail.slice(1)];
    expect(check(approval('root', [tail[0]!, via1]), approvals)).not.toThrow();
    // Reached the long way first, its pins are walked from there: too deep.
    expect(check(approval('root', [via1, tail[0]!]), approvals)).toThrow(expect.objectContaining({ code: 'PROGRAM_COMPOSITION_LIMIT' }));
    // A child pinned twice is checked each time it is reached: as approved the first time, as it was before the second.
    const child = approval('child');
    const other = approval('other', [child]);
    expect(check(approval('root', [child, other]), [child, other])).not.toThrow();
    const pinsItsOlderApproval = approval('other', [{ ...child, authorizationRevision: 1 }]);
    expect(check(approval('root', [child, pinsItsOlderApproval]), [child, pinsItsOlderApproval]))
      .toThrow(expect.objectContaining({ code: 'PROGRAM_CHILD_FORBIDDEN' }));
  });
});
