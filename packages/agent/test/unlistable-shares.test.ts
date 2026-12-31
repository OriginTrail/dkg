import type { OperationContext, SwmAuthorInventoryRowV1 } from '@origintrail-official/dkg-core';
import {
  KnowledgeAssetOperationPublicSnapshotNotFoundError,
  KnowledgeAssetWorkspaceHeadCorruptError,
  WorkspaceSnapshotIntegrityError,
} from '@origintrail-official/dkg-publisher';
import {
  ExactGraphReadError,
  StoreOperationTimeoutError,
  StoreResponseTooLargeError,
  StoreSchedulerBusyError,
} from '@origintrail-official/dkg-storage';
import { describe, expect, it } from 'vitest';
import {
  UNLISTABLE_SHARES_NAMED_AT_ONCE_V1,
  nextUnlistableRecheckV1,
  noteUnlistableSharesV1,
  shareFaultV1,
  unlistableSharesV1,
} from '../src/internal/unlistable-shares.js';
import { CatalogRepairIntegrityErrorV1, observeCatalogRepairStageV1 } from '../src/rfc64/catalog-repair-diagnostics-v1.js';

const at = (stage: Parameters<typeof observeCatalogRepairStageV1>[0], failure: unknown) => (
  observeCatalogRepairStageV1(stage, async () => { throw failure; }).catch((cause: unknown) => (
    new Error('durable catalog asset could not be resolved', { cause })
  )));
const timeout = () => new StoreOperationTimeoutError({ backend: 'test', operation: 'query', timeoutMs: 5 });

describe('what a failed read of a share says about the share', () => {
  it.each([
    ['seal', 'seal', new CatalogRepairIntegrityErrorV1('no author seal')],
    ['content', 'workspace_head', new CatalogRepairIntegrityErrorV1('the head differs')],
    ['content', 'workspace_head', new KnowledgeAssetWorkspaceHeadCorruptError('head')],
    ['content', 'public_snapshot', new KnowledgeAssetOperationPublicSnapshotNotFoundError('missing')],
    ['content', 'public_snapshot', new WorkspaceSnapshotIntegrityError('Immutable graph-scoped public snapshot is missing or corrupt')],
    ['content', 'projection_validation', new Error('a quad that no list can hold')],
  ] as const)('is %s when %s fails with %s', async (reason, stage, failure) => {
    expect(shareFaultV1(await at(stage, failure))).toBe(reason);
  });

  it.each([
    ['a store that took too long', 'public_snapshot', timeout()],
    ['a store that is busy', 'seal', new StoreSchedulerBusyError('queue_full', 'background', 'query')],
    ['a store that is down', 'seal', Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' })],
    ['an answer over the limit of a response', 'workspace_head', new StoreResponseTooLargeError(1, 2)],
    ['a store that answers with something else', 'vm_projection', new CatalogRepairIntegrityErrorV1('differs',
      { cause: new ExactGraphReadError({ kind: 'integrity', code: 'INVALID_QUERY_RESULT', graphIri: 'urn:g', message: 'not a list of quads' }) })],
    ['a damage that is only the echo of a timeout', 'seal', new Error('no answer', { cause: timeout() })],
    ['a file that could not be read', 'public_snapshot', Object.assign(new Error('EMFILE: too many open files'), { code: 'EMFILE' })],
    ['a cancelled read', 'seal', new DOMException('stopped', 'AbortError')],
    ['a failure that nobody knows', 'seal', new TypeError('x is undefined')],
    ['no error at all', 'seal', 'text'],
  ] as const)('is nothing for %s', async (_what, stage, failure) => {
    expect(shareFaultV1(await at(stage, failure))).toBeUndefined();
  });
});

describe('what the log says about shares that were left out', () => {
  const row = (n: number, sealDigest = 'seal-1') => (
    { kaUal: `ual-${n}`, sealDigest, assertionCoordinate: `asset-${n}` } as unknown as SwmAuthorInventoryRowV1);
  const setup = () => {
    const owner = {}, lines: Record<string, unknown>[] = [];
    const write = (level: string) => (_ctx: OperationContext, message: string) => { lines.push({ level, ...JSON.parse(message) }); };
    const note = (now: number, rows: readonly SwmAuthorInventoryRowV1[], leftOut: readonly number[], untried: readonly number[] = []) => (
      noteUnlistableSharesV1(owner, 'scope', {
        contextGraphId: 'graph', authorAddress: 'author', rows, now,
        leftOut: leftOut.map((n) => ({ kaUal: `ual-${n}`, reason: 'content' as const })),
        untried: new Set(untried.map((n) => `ual-${n}`)),
        log: { info: write('info'), warn: write('warn') },
      }));
    return { note, lines, known: () => [...unlistableSharesV1(owner, 'scope')] };
  };

  it('names a share once, and again only for another content', () => {
    const { note, lines, known } = setup();
    note(0, [row(1), row(2)], []);
    expect(known()).toEqual([]);
    note(0, [row(1), row(2)], [1]);
    note(29_999, [row(1), row(2)], [1]);
    expect(lines).toEqual([]);
    expect(known()).toEqual(['ual-1']);
    note(30_000, [row(1), row(2)], [1]);
    note(90_000, [row(1), row(2)], [1]);
    expect(lines).toEqual([expect.objectContaining({ level: 'warn', event: 'catalog_share_left_out', name: 'asset-1', reason: 'content' })]);
    // Shared again, and damaged again.
    note(100_000, [row(1, 'seal-2')], [1]);
    note(130_000, [row(1, 'seal-2')], [1]);
    expect(lines).toHaveLength(2);
  });

  it('says when a share that it named is listed, and says nothing for one it never named', () => {
    const { note, lines, known } = setup();
    note(0, [row(1), row(2)], [1]);
    note(30_000, [row(1), row(2)], [1, 2]);
    note(31_000, [row(1), row(2)], []);
    expect(lines.map(({ event, kaUal }) => [event, kaUal])).toEqual([
      ['catalog_share_left_out', 'ual-1'], ['catalog_share_listed_again', 'ual-1'],
    ]);
    expect(known()).toEqual([]);
  });

  it('forgets a share that its author removed, and remembers one that a full list did not come to', () => {
    const { note, known } = setup();
    note(0, [row(1), row(2)], [1, 2]);
    note(1, [row(2)], [], [2]);
    expect(known()).toEqual(['ual-2']);
  });

  it('writes a limited number of lines at once', () => {
    const { note, lines } = setup();
    const many = Array.from({ length: UNLISTABLE_SHARES_NAMED_AT_ONCE_V1 + 5 }, (_, n) => n);
    const rows = many.map((n) => row(n));
    note(0, rows, many);
    note(30_000, rows, many);
    expect(lines).toHaveLength(UNLISTABLE_SHARES_NAMED_AT_ONCE_V1);
    note(60_000, rows, many);
    note(90_000, rows, many);
    expect(lines).toHaveLength(many.length);
  });
});

describe('when a list that left shares out is tried again', () => {
  it('waits a minute, then twice as long each time, up to an hour, and starts over after a change', () => {
    let recheck = nextUnlistableRecheckV1(undefined, 'head-1', 1, 0);
    const waits = [recheck!.delayMs];
    for (let i = 0; i < 7; i++) { recheck = nextUnlistableRecheckV1(recheck, 'head-1', 1, 0); waits.push(recheck!.delayMs); }
    expect(waits.map((ms) => ms / 60_000)).toEqual([1, 2, 4, 8, 16, 32, 60, 60]);
    expect(nextUnlistableRecheckV1(recheck, 'head-2', 1, 5)).toEqual({ atMs: 60_005, delayMs: 60_000, inventoryHead: 'head-2' });
    expect(nextUnlistableRecheckV1(recheck, 'head-1', 0, 0)).toBeUndefined();
  });
});
