import { expect, it } from 'vitest';
import { neighbours, withoutTurns, type Turn } from './turns.js';

const [A, B, C] = ['0xa', '0xb', '0xc'];

/** One write per block: a wallet's Random Sampling write, or `other` for a write of another kind by A. */
const writes = (...signers: string[]): Turn[] => signers.map((from, block) => (from === 'other'
  ? { block, from: A, call: 'other', succeeded: true }
  : { block, from, call: block % 2 ? 'submitProof' : 'createChallenge', succeeded: true }));

it('names a wallet that never signs, however many pairs of neighbours the others make', () => {
  const turns = writes(...Array.from({ length: 6 }, () => [A, B, 'other']).flat());
  expect(neighbours(turns, [])).toHaveLength(6);
  expect(withoutTurns(turns, [A, B, C], 1)).toEqual([C]);
});

it('names nobody once each wallet has signed often enough', () => {
  const round = writes(A, B, C, A, B, C);
  expect(withoutTurns(round, [A, B, C], 2)).toEqual([]);
  expect(withoutTurns(round.slice(0, 5), [A, B, C], 2)).toEqual([C]);
});

it('counts neither a reverted write nor one of another kind', () => {
  const turns: Turn[] = [
    { block: 1, from: A, call: 'submitProof', succeeded: false },
    { block: 2, from: B, call: 'other', succeeded: true },
    { block: 3, from: C, call: 'createChallenge', succeeded: true },
  ];
  expect(withoutTurns(turns, [A, B, C], 1)).toEqual([A, B]);
});

it('takes two writes with a failed tick between them for no pair', () => {
  expect(neighbours(writes(A, B, C), [{ block: 1 }]).map(([first]) => first.from)).toEqual([A]);
});
