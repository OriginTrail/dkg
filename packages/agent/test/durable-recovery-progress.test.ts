/**
 * #2063: what `DurableRecoveryProgress` knows of the graphs, told directly of stored assets, attempts
 * and changes of the sync scope. sync-progress-recovery.test.ts has what the recovery runner tells it.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { SYNC_PROGRESS_MAX_COUNTED_IDS, syncProgressUsage } from '@origintrail-official/dkg-core';
import type { RecoveryObservation } from '../src/sync/durable-recovery-action.js';
import { DurableRecoveryProgress } from '../src/sync/durable-recovery-progress.js';
import type { DurableRecoveryExecutionOutcome } from '../src/sync/durable-recovery-runner.js';
import { syncScopeOwner } from './_helpers/sync-scope.js';

/** How many graphs outside the sync scope the record of these tests remembers. The interval's figures have a limit of their own. */
const REMEMBERED_OUTSIDE = 8;

let progress: DurableRecoveryProgress;
/** What the node syncs: it tells the record of every change. */
let owner: ReturnType<typeof syncScopeOwner>;
const setScope = (graphs: readonly string[]) => owner.replaceSyncContextGraphs(graphs);
const joinScope = (...graphs: string[]) => { for (const graph of graphs) owner.addSyncContextGraph(graph); };
const leaveScope = (graph: string) => { owner.removeSyncContextGraph(graph); };

/** What an action of an attempt showed, or something that happens before the next one. */
type Step = RecoveryObservation | (() => void);
/** A whole attempt of the graph. Without an outcome, it threw. */
const attempt = (graph: string, steps: readonly Step[], outcome: DurableRecoveryExecutionOutcome | undefined) => {
  const running = progress.startAttempt(graph);
  for (const step of steps) {
    if (typeof step === 'function') step();
    else running.actionEnded(step);
  }
  running.attemptEnded(outcome);
};
const stores = (graph: string) => () => { progress.assetStored(graph); };
/** An attempt whose only peer failed, after `steps`. */
const failShort = (graph: string, ...steps: Step[]) => attempt(graph, [...steps, 'failed'], 'no-progress');
/** An attempt that found the graph complete, after `steps`. */
const confirm = (graph: string, ...steps: Step[]) => attempt(graph, [...steps, 'complete'], 'terminal');

const recovering = () => progress.recoveringGraphs();
/** The figures of one line: the number of recovering graphs, and what was counted since the last line. */
const takeLine = () => ({ graphsRecovering: recovering(), ...syncProgressUsage.take() });

/** Graphs outside the sync scope store single assets: by default as many as the node remembers of them. */
const othersStore = (graphs = REMEMBERED_OUTSIDE, name = 'single') => {
  for (let index = 0; index < graphs; index += 1) progress.assetStored(`${name}-${index}`);
};
const numbered = (graphs: number) => Array.from({ length: graphs }, (_, index) => `g${index}`);

beforeEach(() => {
  syncProgressUsage.reset();
  owner = syncScopeOwner();
  progress = new DurableRecoveryProgress(owner.syncScope, REMEMBERED_OUTSIDE);
});

describe('a graph of the sync scope', () => {
  it('recovers as soon as its first transfer stores something, while that transfer still runs', () => {
    joinScope('g');
    const during: number[] = [];
    const look = () => { during.push(recovering()); };
    confirm('g', look, stores('g'), look);
    expect(during).toEqual([0, 1]);
    expect(takeLine()).toMatchObject({ graphsRecovering: 0, graphsReached: 1 });
    // What another part of sync stores says nothing of the graph while no attempt runs.
    progress.assetStored('g');
    expect(recovering()).toBe(0);
  });

  it('with an earlier unconfirmed asset recovers once a peer has nothing for it, until one that has it confirms it', () => {
    joinScope('g');
    progress.assetStored('g');
    for (let check = 0; check < 2; check += 1) {
      attempt('g', ['empty'], 'terminal');
      expect(takeLine()).toMatchObject({ graphsRecovering: 1, graphsReached: 0 });
    }
    confirm('g');
    expect(takeLine()).toMatchObject({ graphsRecovering: 0, graphsReached: 1 });
  });

  it('of which nothing was stored does not recover once a peer has nothing for it', () => {
    joinScope('g');
    failShort('g');
    expect(recovering()).toBe(1);
    attempt('g', ['empty'], 'terminal');
    expect(takeLine()).toMatchObject({ graphsRecovering: 0, graphsReached: 0 });
  });

  it('recovers when its attempt broke off after a peer was asked, and not when it broke off before', () => {
    joinScope('before', 'after');
    progress.assetStored('before');
    attempt('before', [], undefined);
    expect(recovering()).toBe(0);
    attempt('after', ['answered'], undefined);
    expect(recovering()).toBe(1);
  });

  it('is not changed by a read', () => {
    joinScope('g');
    const read = () => { expect([recovering(), recovering()]).toEqual([1, 1]); };
    attempt('g', [stores('g'), 'answered', read, 'failed', read, 'empty'], 'terminal');
    read();
    confirm('g');
    expect(takeLine()).toMatchObject({ graphsRecovering: 0, graphsReached: 1 });
  });

  it('is counted however many recover, and no longer once the last of them is done', () => {
    const graphs = numbered(SYNC_PROGRESS_MAX_COUNTED_IDS + 5);
    joinScope(...graphs);
    for (const graph of graphs) failShort(graph, stores(graph));
    expect(takeLine()).toMatchObject({
      graphsRecovering: graphs.length, assetsStored: graphs.length, storedGraphs: SYNC_PROGRESS_MAX_COUNTED_IDS,
    });
    for (const graph of graphs.slice(5)) confirm(graph);
    expect(recovering()).toBe(5);
    for (const graph of graphs.slice(0, 5)) confirm(graph);
    expect(recovering()).toBe(0);
  });

  it('is known to have stored something, however many others did after it', () => {
    const graphs = numbered(REMEMBERED_OUTSIDE + 1);
    joinScope(...graphs);
    for (const graph of graphs) progress.assetStored(graph);
    othersStore();

    // The second peer has nothing for it, which proves nothing.
    attempt('g0', ['failed', 'empty'], 'terminal');
    expect(takeLine()).toMatchObject({ graphsRecovering: 1, graphsReached: 0 });
    confirm('g0');
    expect(takeLine()).toMatchObject({ graphsRecovering: 0, graphsReached: 1 });

    for (const graph of graphs.slice(1)) confirm(graph);
    expect(takeLine()).toMatchObject({ graphsRecovering: 0, graphsReached: REMEMBERED_OUTSIDE });
  });

  it('is known between attempts to have stored assets while it recovers, however many graphs stored something after it', () => {
    joinScope('stored first', 'recovering first');
    failShort('stored first', stores('stored first'));
    failShort('recovering first');
    progress.assetStored('recovering first');
    othersStore();
    for (const graph of ['stored first', 'recovering first']) attempt(graph, ['empty'], 'terminal');
    expect(takeLine()).toMatchObject({ graphsRecovering: 2, graphsReached: 0 });
    for (const graph of ['stored first', 'recovering first', 'stored first']) confirm(graph);
    expect(takeLine()).toMatchObject({ graphsRecovering: 0, graphsReached: 2 });
  });

  it.each<{ ending: string; steps: Step[]; line: object }>([
    { ending: 'its finish', steps: ['complete'], line: { graphsRecovering: 0, graphsReached: 1 } },
    { ending: 'a peer that has nothing for it', steps: ['failed', 'empty'], line: { graphsRecovering: 1, graphsReached: 0 } },
  ])('is known at $ending to have stored something in the running transfer, however many graphs did after it', ({ steps, line }) => {
    joinScope('g');
    attempt('g', [stores('g'), () => othersStore(), ...steps], 'terminal');
    expect(takeLine()).toMatchObject(line);
  });
});

describe('the end of an attempt', () => {
  /** Whether the graph recovers after it, by what its actions showed and whether something was stored for it before. */
  it.each<{ showed: RecoveryObservation[]; outcome: DurableRecoveryExecutionOutcome; stored?: boolean; recovers: boolean }>([
    { showed: ['failed'], outcome: 'no-progress', recovers: true },
    { showed: ['answered'], outcome: 'no-progress', recovers: true },
    { showed: ['no-verdict'], outcome: 'no-progress', recovers: false },
    { showed: ['no-verdict'], outcome: 'no-progress', stored: true, recovers: false },
    // Put off for want of a sync slot, only a peer that failed right before counts, or something stored.
    { showed: ['failed'], outcome: 'deferred', recovers: true },
    { showed: ['failed', 'no-verdict'], outcome: 'deferred', recovers: true },
    { showed: ['answered', 'failed'], outcome: 'deferred', recovers: true },
    { showed: ['answered'], outcome: 'deferred', recovers: false },
    { showed: ['failed', 'answered'], outcome: 'deferred', recovers: false },
    { showed: ['failed', 'answered', 'no-verdict'], outcome: 'deferred', recovers: false },
    { showed: ['answered'], outcome: 'deferred', stored: true, recovers: true },
    { showed: ['no-verdict'], outcome: 'deferred', stored: true, recovers: false },
    // The store was too slow to confirm a graph that a full download found complete: only what was stored since counts.
    { showed: ['unconfirmed'], outcome: 'no-progress', recovers: false },
    { showed: ['unconfirmed'], outcome: 'no-progress', stored: true, recovers: false },
    { showed: ['failed', 'answered', 'unconfirmed'], outcome: 'no-progress', recovers: false },
    { showed: ['answered', 'unconfirmed'], outcome: 'no-progress', stored: true, recovers: true },
    // What came before the boundary no longer matters, nor before a peer without the graph when nothing was stored.
    { showed: ['failed', 'answered', 'complete'], outcome: 'terminal', stored: true, recovers: false },
    { showed: ['failed', 'empty'], outcome: 'terminal', recovers: false },
    { showed: ['failed', 'empty'], outcome: 'terminal', stored: true, recovers: true },
  ])('leaves its graph recovering: $recovers, after $showed, $outcome, stored before: $stored', ({ showed, outcome, stored = false, recovers }) => {
    joinScope('g');
    if (stored) progress.assetStored('g');
    attempt('g', showed, outcome);
    expect(recovering()).toBe(recovers ? 1 : 0);
  });

  it('for want of a slot clears an earlier failure once a peer served the graph, unless something was stored for it', () => {
    joinScope('empty', 'stored');
    failShort('empty');
    failShort('stored', stores('stored'));
    expect(recovering()).toBe(2);
    for (const graph of ['empty', 'stored']) attempt(graph, ['no-verdict'], 'deferred');
    expect(recovering()).toBe(2);
    for (const graph of ['empty', 'stored']) attempt(graph, ['answered'], 'deferred');
    expect(recovering()).toBe(1);
    confirm('stored');
    expect(recovering()).toBe(0);
  });

  it('at a store too slow to confirm the graph clears an earlier failure too, unless something was stored for it', () => {
    joinScope('empty', 'stored');
    failShort('empty');
    failShort('stored', stores('stored'));
    for (const graph of ['empty', 'stored']) attempt(graph, ['unconfirmed'], 'no-progress');
    expect(recovering()).toBe(1);
    confirm('stored');
    expect(recovering()).toBe(0);
  });
});

describe('two attempts of one graph', () => {
  it('take no late end of the first for the end of the second', () => {
    joinScope('g');
    const first = progress.startAttempt('g');
    first.actionEnded('answered');
    const second = progress.startAttempt('g');
    first.attemptEnded('no-progress');
    expect(recovering()).toBe(1);
    leaveScope('g');
    expect(recovering()).toBe(0);
    progress.assetStored('g');
    othersStore();
    second.actionEnded('complete');
    second.attemptEnded('terminal');
    expect(takeLine().graphsReached).toBe(1);
  });

  it('go each by the peers that it asked itself', () => {
    joinScope('g');
    const [unasked, failed] = [progress.startAttempt('g'), progress.startAttempt('g')];
    failed.actionEnded('failed');
    unasked.attemptEnded('no-progress');
    expect(recovering()).toBe(0);
    const answered = progress.startAttempt('g');
    answered.actionEnded('answered');
    answered.attemptEnded('deferred');
    expect(recovering()).toBe(0);
    failed.attemptEnded('deferred');
    expect(recovering()).toBe(1);
  });
});

describe('a graph that leaves or joins the sync scope', () => {
  it('no longer recovers once it left', () => {
    joinScope('left', 'kept');
    failShort('left', stores('left'));
    failShort('kept');
    expect(recovering()).toBe(2);
    leaveScope('left');
    expect(takeLine()).toMatchObject({ graphsRecovering: 1, graphsReached: 0 });
  });

  it.each([{ read: true }, { read: false }])('has its finish counted after it stored something, left and came back, read meanwhile: $read', ({ read }) => {
    joinScope('g');
    failShort('g', stores('g'));
    leaveScope('g');
    if (read) expect(recovering()).toBe(0);
    joinScope('g');
    // It came back, but no attempt has asked for it since.
    expect(recovering()).toBe(0);
    confirm('g');
    expect(takeLine()).toMatchObject({ graphsRecovering: 0, graphsReached: 1 });
  });

  it('no longer recovers when it leaves while its attempt runs, and has its finish counted', () => {
    joinScope('g');
    const during: number[] = [];
    confirm('g', stores('g'), 'answered', () => {
      during.push(recovering());
      leaveScope('g');
      during.push(recovering());
      othersStore();
    });
    expect(during).toEqual([1, 0]);
    expect(takeLine().graphsReached).toBe(1);
  });

  it('is known to have stored something in a running attempt after it left', () => {
    joinScope('g');
    failShort('g');
    confirm('g', () => {
      leaveScope('g');
      expect(recovering()).toBe(0);
      progress.assetStored('g');
      othersStore();
    });
    expect(takeLine().graphsReached).toBe(1);
  });

  it.each<{ ends: string; steps: Step[]; outcome: DurableRecoveryExecutionOutcome | undefined; reached: number }>([
    { ends: 'ends short', steps: ['failed'], outcome: 'no-progress', reached: 0 },
    { ends: 'stores something and ends short', steps: [stores('g'), 'failed'], outcome: 'no-progress', reached: 1 },
    { ends: 'goes further, then ends short', steps: ['answered', 'failed'], outcome: 'no-progress', reached: 0 },
    { ends: 'goes further, then breaks off', steps: ['answered'], outcome: undefined, reached: 0 },
    { ends: 'is put off after a peer failed', steps: ['failed'], outcome: 'deferred', reached: 0 },
  ])('never recovers when it leaves during an attempt that $ends, also once it is back', ({ steps, outcome, reached }) => {
    joinScope('g');
    attempt('g', [() => leaveScope('g'), ...steps], outcome);
    expect(recovering()).toBe(0);
    joinScope('g');
    expect(recovering()).toBe(0);
    confirm('g');
    expect(takeLine()).toMatchObject({ graphsRecovering: 0, graphsReached: reached });
    // Back in the scope, it counts as any other graph does.
    failShort('g');
    expect(recovering()).toBe(1);
  });

  it.each([
    { change: 'joined', before: [], after: ['g'], others: 0 },
    { change: 'joined', before: [], after: ['g'], others: REMEMBERED_OUTSIDE },
    { change: 'left', before: ['g'], after: [], others: REMEMBERED_OUTSIDE - 1 },
  ])('has one finish counted when it $change after it stored something, also when $others others did later', ({ before, after, others }) => {
    setScope(before);
    progress.assetStored('g');
    setScope(after);
    expect(recovering()).toBe(0);
    othersStore(others);
    confirm('g');
    expect(takeLine().graphsReached).toBe(1);
    // Nothing was stored since, also when the scope changes once more.
    for (const scope of [after, before]) {
      setScope(scope);
      confirm('g');
      expect(takeLine().graphsReached).toBe(0);
    }
  });
});

describe('graphs outside the sync scope', () => {
  it('have one finish counted while they are recovered there', () => {
    progress.assetStored('g');
    confirm('g');
    expect(takeLine().graphsReached).toBe(1);
    confirm('g');
    expect(takeLine().graphsReached).toBe(0);
  });

  it.each([{ when: 'while its attempt runs', reached: 1 }, { when: 'after its attempt has ended', reached: 0 }])(
    'are kept only as long as their attempt runs, when enough others store something $when: $reached', ({ reached }) => {
      attempt('g', [stores('g'), () => { if (reached === 1) othersStore(); }], 'no-progress');
      if (reached === 0) othersStore();
      confirm('g');
      expect(takeLine().graphsReached).toBe(reached);
    },
  );

  it.each<{ name: string; steps: Step[]; outcome: DurableRecoveryExecutionOutcome | undefined }>([
    { name: 'was answered by a peer without the graph', steps: ['empty'], outcome: 'terminal' },
    { name: 'was put off', steps: ['no-verdict'], outcome: 'deferred' },
    { name: 'broke off', steps: [], outcome: undefined },
  ])('are not held by an attempt that $name before they left', ({ steps, outcome }) => {
    joinScope('g');
    progress.assetStored('g');
    attempt('g', steps, outcome);
    leaveScope('g');
    expect(recovering()).toBe(0);
    othersStore();
    confirm('g');
    expect(takeLine()).toMatchObject({ graphsRecovering: 0, graphsReached: 0 });
  });

  it('are the latest again with each asset stored for them, so that others are forgotten first', () => {
    progress.assetStored('again');
    progress.assetStored('once');
    othersStore(REMEMBERED_OUTSIDE - 2);
    progress.assetStored('again');
    progress.assetStored('one more');
    joinScope('again', 'once');
    syncProgressUsage.take();
    // For `again` a peer without it proves nothing. Of `once` the record knows nothing any more.
    for (const [graph, stored] of [['again', 1], ['once', 0]] as const) {
      attempt(graph, ['empty'], 'terminal');
      expect(takeLine()).toMatchObject({ graphsRecovering: stored, graphsReached: 0 });
      confirm(graph);
      expect(takeLine()).toMatchObject({ graphsRecovering: 0, graphsReached: stored });
    }
    confirm('again');
    expect(takeLine()).toMatchObject({ graphsReached: 0 });
  });

  it('are forgotten from the oldest once there are too many, also those that left the scope', () => {
    const graphs = numbered(REMEMBERED_OUTSIDE + 5);
    joinScope(...graphs);
    for (const graph of graphs) progress.assetStored(graph);
    setScope([]);
    progress.assetStored('one more');

    for (const graph of graphs.slice(0, 6)) confirm(graph);
    expect(takeLine().graphsReached).toBe(0);
    confirm('g6');
    expect(takeLine().graphsReached).toBe(1);
  });

  it.each([
    { newer: REMEMBERED_OUTSIDE - 1, reached: 1 }, { newer: REMEMBERED_OUTSIDE, reached: 0 },
  ])('have the finish of one counted after $newer newer ones: $reached', ({ newer, reached }) => {
    othersStore(REMEMBERED_OUTSIDE, 'older');
    progress.assetStored('g');
    othersStore(newer, 'newer');
    confirm('g');
    expect(takeLine().graphsReached).toBe(reached);
  });

  it('are forgotten before one that has just left the scope', () => {
    othersStore();
    joinScope('g');
    progress.assetStored('g');
    leaveScope('g');
    expect(recovering()).toBe(0);
    confirm('g');
    expect(takeLine().graphsReached).toBe(1);
    confirm('single-0');
    expect(takeLine().graphsReached).toBe(0);
  });

  it('are known again once they store something, after the scope lost more graphs than are kept', () => {
    const graphs = numbered(REMEMBERED_OUTSIDE + 5);
    joinScope(...graphs);
    for (const graph of graphs) progress.assetStored(graph);
    setScope([]);
    progress.assetStored('g0');
    confirm('g0');
    expect(takeLine().graphsReached).toBe(1);
  });
});

it('remembers 1,024 graphs outside the sync scope unless told otherwise', () => {
  for (const { newer, reached } of [{ newer: 1_023, reached: 1 }, { newer: 1_024, reached: 0 }]) {
    progress = new DurableRecoveryProgress(syncScopeOwner().syncScope);
    progress.assetStored('g');
    othersStore(newer);
    confirm('g');
    expect(takeLine().graphsReached).toBe(reached);
  }
});

it('keeps a graph that joins while another leaves, also when it is the oldest of those outside', () => {
  joinScope('g');
  progress.assetStored('g');
  othersStore();
  setScope(['single-0']);
  for (const graph of ['single-0', 'g']) confirm(graph);
  expect(takeLine().graphsReached).toBe(2);
});

it('follows every graph of one change, also after graphs that it knows nothing of', () => {
  joinScope('unknown before', 'left');
  failShort('left', stores('left'));
  progress.assetStored('joined');
  setScope(['unknown now', 'joined']);
  expect(recovering()).toBe(0);
  // Enough others that a graph outside the scope is forgotten. The one that left is the oldest of them.
  othersStore();
  for (const graph of ['joined', 'left']) confirm(graph);
  expect(takeLine().graphsReached).toBe(1);
});

it('asks the sync scope only about the graph of a write or a change and those it displaces, however many the node syncs', () => {
  const graphs = numbered(5_000);
  let asked = 0;
  const { syncScope } = owner;
  progress = new DurableRecoveryProgress({
    has: (graph) => { asked += 1; return syncScope.has(graph); }, follow: (follower) => syncScope.follow(follower),
  }, REMEMBERED_OUTSIDE);
  let mostAsked = 0;
  const counted = (use: () => void) => { asked = 0; use(); mostAsked = Math.max(mostAsked, asked); };

  for (const graph of graphs) counted(() => joinScope(graph));
  for (const graph of graphs) counted(stores(graph));
  for (let index = 0; index < 100; index += 1) counted(stores(`outside-${index}`));
  counted(() => leaveScope('g0'));
  expect(mostAsked).toBeLessThan(10);

  othersStore();
  syncProgressUsage.reset();
  for (const graph of ['g1', 'g4999']) confirm(graph);
  expect(takeLine().graphsReached).toBe(2);
  // This one left the scope before the last ones were stored.
  confirm('g0');
  expect(takeLine().graphsReached).toBe(0);
});
