/** How the suite reads a node's transactions: whose turn it was. No devnet needed. */

/** One transaction of the observed node. `other`: anything but a Random Sampling write. */
export interface Turn {
  block: number;
  from: string;
  call: 'createChallenge' | 'submitProof' | 'other';
  succeeded: boolean;
}

/** A tick that may have spent a wallet's turn without a transaction, at the block it was seen. */
export interface FailedTick { block: number }

/** Two Random Sampling writes in a row, with no other write or failed tick between them. */
export function neighbours(turns: readonly Turn[], failedTicks: readonly FailedTick[]): Array<[Turn, Turn]> {
  return turns.slice(1)
    .map((second, i): [Turn, Turn] => [turns[i]!, second])
    .filter(([first, second]) => first.call !== 'other' && second.call !== 'other'
      && !failedTicks.some(({ block }) => block >= first.block && block < second.block));
}

/**
 * Those of `wallets` that signed fewer than `times` successful Random Sampling writes. Pairs of neighbours
 * don't tell: the same two wallets can make all of them, with other writes in between.
 */
export const withoutTurns = (turns: readonly Turn[], wallets: readonly string[], times: number): string[] =>
  wallets.filter((wallet) => turns.filter(({ from, call, succeeded }) =>
    from === wallet && call !== 'other' && succeeded).length < times);
