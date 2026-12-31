// What `chain.approvalPolicy` promises (section 8 of the node's skill file),
// written down once more, apart from the node's own code: how much a wallet
// lets the contract take from it before a publish, and what is left afterwards.

export const EVERYTHING = 2n ** 256n - 1n;
const larger = (a, b) => (a > b ? a : b);

/** The amount of the one approval that a publish of this cost needs, or null when the allowance is enough. */
export function dueApproval({ mode, multiple = 20n, refillBelowPercent = 10n }, cost, allowance) {
  if (mode === 'per-publish') return allowance < cost ? cost : null;
  if (mode === 'unlimited') return allowance < cost ? EVERYTHING : null;
  if (mode !== 'replenishing') throw new Error(`no such approval policy: ${mode}`);
  const target = larger(cost * multiple, cost);
  return allowance < larger((target * refillBelowPercent) / 100n, cost) ? target : null;
}

/** What a publish of this cost leaves of an allowance. One over everything is never used up. */
export const allowanceLeft = (allowance, cost) => (allowance === EVERYTHING ? EVERYTHING : allowance - cost);

/**
 * Holds publishes against a policy: { wallet, cost, approvals, left } in their
 * order, with the amounts approved for each and the allowance the chain has
 * afterwards. `allowances` has what every wallet had allowed before the first.
 * Throws at the first one that differs, else gives the number of publishes with
 * an approval and without.
 */
export function holdToPolicy(policy, publishes, allowances) {
  if (publishes.length === 0) throw new Error('there is no publish to look at');
  const present = new Map(Object.entries(allowances));
  let approved = 0;
  for (const [index, { wallet, cost, approvals, left }] of publishes.entries()) {
    if (cost <= 0n) throw new Error(`publish ${index + 1} cost nothing, so it shows nothing about allowances`);
    const before = present.get(wallet);
    if (before === undefined) throw new Error(`the allowance of ${wallet} before publish ${index + 1} is not known`);
    const due = dueApproval(policy, cost, before);
    const expected = due === null ? [] : [due];
    if (approvals.length !== expected.length || approvals.some((amount, i) => amount !== expected[i])) {
      throw new Error(`publish ${index + 1} cost ${cost} with ${before} allowed before: approved [${approvals}], due [${expected}]`);
    }
    const remains = allowanceLeft(due ?? before, cost);
    if (left !== remains) throw new Error(`publish ${index + 1} left an allowance of ${left}, due ${remains}`);
    present.set(wallet, left);
    approved += expected.length;
  }
  return { approved, without: publishes.length - approved };
}
