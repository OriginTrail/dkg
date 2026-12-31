import { describe, expect, it } from 'vitest';
import { catchupPlaneReady } from '../src/sync/catchup-proof.js';
import { emptySharedMemorySyncResult, recordSharedMemoryPhaseFailure } from '../src/sync/shared-memory-diagnostics.js';
import { SwmCatchupRounds, type SwmCatchupRound } from '../src/sync/swm-catchup-rounds.js';

/** A peer that answered its whole round and had nothing to send. */
function emptyRound(fromAuthority = false): SwmCatchupRound {
  return {
    shared: { ...emptySharedMemorySyncResult(), emptyResponses: 1, completedPhases: 2 },
    options: { completedWithoutFailure: true, fromAuthority },
  };
}

/** A peer whose round ran out of time. */
const timedOutRound: SwmCatchupRound = {
  shared: { ...emptySharedMemorySyncResult(), timedOutPhases: 1 },
  options: { completedWithoutFailure: false },
};

/** A peer whose transport failed after it began to answer, with or without a row of the graph accepted from it. */
function brokeOffRound(deliveredNoRows: boolean): SwmCatchupRound {
  const shared = emptySharedMemorySyncResult();
  recordSharedMemoryPhaseFailure(shared, 'transport');
  return { shared, options: { completedWithoutFailure: false, deliveredNoRows } };
}

function folded(rounds: readonly SwmCatchupRound[]): SwmCatchupRounds {
  const accumulator = new SwmCatchupRounds();
  rounds.forEach(({ shared, options }, index) => accumulator.fold(`peer-${index}`, shared, options));
  return accumulator;
}

describe('whether more shared-memory rounds would prove a public graph', () => {
  it('checks each new completion against committed rounds without mutating them', () => {
    const rounds = folded([emptyRound()]);
    const preview = rounds.preview();
    const before = structuredClone(rounds.completion);
    const finished: SwmCatchupRound[] = [];
    for (const round of [emptyRound(), emptyRound(true), emptyRound(), timedOutRound]) {
      finished.unshift(round);
      preview.add(round);
      const actual = folded([emptyRound(), ...finished]);
      expect(preview.ready()).toBe(catchupPlaneReady(actual.completion, actual.diagnostics, { isPrivate: false }));
      expect(preview.ready({ answered: false })).toBe(catchupPlaneReady(actual.completion, {
        ...actual.diagnostics, authorityUnanswered: !finished.some(r => r.options?.fromAuthority && r.options.completedWithoutFailure),
      }, { isPrivate: false }));
      expect(rounds.completion).toEqual(before);
      expect(rounds.diagnostics.timedOutPhases).toBe(0);
    }
    expect(preview.ready()).toBe(false);
  });

  it('retains a timeout committed before a preview even after clean completions', () => {
    const rounds = folded([timedOutRound]);
    const preview = rounds.preview();
    const finished: SwmCatchupRound[] = [];
    for (const round of [emptyRound(), emptyRound(true)]) {
      finished.push(round);
      preview.add(round);
      const fresh = rounds.preview();
      finished.forEach(item => fresh.add(item));
      const actual = folded([timedOutRound, ...finished]);
      const verdict = catchupPlaneReady(actual.completion, actual.diagnostics, { isPrivate: false });
      expect(verdict).toBe(false);
      expect(preview.ready()).toBe(verdict);
      expect(fresh.ready()).toBe(verdict);
      expect(rounds.diagnostics.timedOutPhases).toBe(1);
    }
  });

  it('proves it once the peers answered clean and empty', () => {
    expect(new SwmCatchupRounds().provenWith([emptyRound(), emptyRound()])).toBe(true);
  });

  it('does not prove it with no round', () => {
    expect(new SwmCatchupRounds().provenWith([])).toBe(false);
  });

  it('does not prove it past a peer whose answer is incomplete', () => {
    expect(new SwmCatchupRounds().provenWith([emptyRound(), timedOutRound])).toBe(false);
  });

  it('does not prove an empty graph while its plane authority has not answered', () => {
    const rounds = new SwmCatchupRounds();

    expect(rounds.provenWith([emptyRound(), emptyRound()], { answered: false })).toBe(false);
    expect(rounds.provenWith([emptyRound(), emptyRound(true)], { answered: false })).toBe(true);
    expect(rounds.provenWith([emptyRound()], { answered: true })).toBe(true);
  });

  it('counts the rounds folded before, and leaves them as they were', () => {
    const rounds = folded([emptyRound(), emptyRound()]);
    const completion = { ...rounds.completion };
    const diagnostics = JSON.stringify(rounds.diagnostics);

    expect(rounds.provenWith([])).toBe(true);
    expect(rounds.provenWith([timedOutRound])).toBe(false);
    expect(rounds.completion).toEqual(completion);
    expect(JSON.stringify(rounds.diagnostics)).toBe(diagnostics);
  });

  it.each([
    ['clean empty peers', [emptyRound(), emptyRound()]],
    ['a peer that ran out of time', [emptyRound(), timedOutRound]],
    ['a peer that broke off without a row', [emptyRound(), emptyRound(), brokeOffRound(true)]],
    ['a peer that broke off after rows were accepted from it', [emptyRound(), emptyRound(), brokeOffRound(false)]],
  ])('gives the verdict the fold gives for %s', (_label, rounds) => {
    const accumulator = folded(rounds);
    const verdict = catchupPlaneReady(accumulator.completion, accumulator.diagnostics, { isPrivate: false });

    expect(new SwmCatchupRounds().provenWith(rounds)).toBe(verdict);
  });

  it('lets a peer that broke off without a row stand aside, and not one that delivered rows', () => {
    expect(new SwmCatchupRounds().provenWith([emptyRound(), emptyRound(), brokeOffRound(true)])).toBe(true);
    expect(new SwmCatchupRounds().provenWith([emptyRound(), emptyRound(), brokeOffRound(false)])).toBe(false);
    expect(folded([brokeOffRound(true)]).completion).toMatchObject({
      brokeOffWithoutRowsPeers: 1, brokeOffWithoutRowsFailedPhases: 1, brokeOffWithoutRowsTimedOutPhases: 0,
    });
  });

  it('counts a selected scope proven by its provider', () => {
    const selected: SwmCatchupRound = {
      shared: { ...emptySharedMemorySyncResult(), completedPhases: 2 },
      options: { completedWithoutFailure: true, selectedScopeProven: true },
    };

    expect(folded([selected]).completion.selectedScopeCompletePeers).toBe(1);
    expect(new SwmCatchupRounds().provenWith([selected])).toBe(true);
  });
});
