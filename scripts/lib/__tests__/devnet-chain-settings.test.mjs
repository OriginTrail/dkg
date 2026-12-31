// The two helpers of scripts/devnet-test-chain-settings.mjs: the clock of a node
// that lives ahead, and the allowances that an approval policy promises.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { allowanceLeft, dueApproval, EVERYTHING, holdToPolicy } from '../devnet-approval-policy.mjs';
import { shiftedDate } from '../devnet-shifted-clock.mjs';

const DAY = 86_400_000;
const near = (a, b) => Math.abs(a - b) < 5_000;

test('the shifted clock is ahead wherever the present time is asked for, and nowhere else', () => {
  const Shifted = shiftedDate(Date, DAY);
  assert.ok(near(Shifted.now(), Date.now() + DAY));
  assert.ok(near(new Shifted().getTime(), Date.now() + DAY));
  assert.ok(near(Date.parse(Shifted()), Date.now() + DAY));
  assert.equal(new Shifted(5).getTime(), 5);
  assert.equal(new Shifted('2026-01-01T00:00:00Z').toISOString(), '2026-01-01T00:00:00.000Z');
  assert.equal(new Shifted(2026, 0, 1).getTime(), new Date(2026, 0, 1).getTime());
  assert.equal(Shifted.UTC(2026, 0, 1), Date.UTC(2026, 0, 1));
  assert.ok(new Shifted() instanceof Date && new Date() instanceof Shifted);
  assert.throws(() => shiftedDate(Date, 0), /above 0/);
  assert.throws(() => shiftedDate(Date, Number('soon')), /above 0/);
});

test('a process and its children get the shifted clock through NODE_OPTIONS', () => {
  const env = { ...process.env, NODE_OPTIONS: `--import ${new URL('../devnet-shifted-clock.mjs', import.meta.url).href}`, DEVNET_CLOCK_SHIFT_MS: String(DAY) };
  const inner = 'process.stdout.write(String(Date.now()))';
  const outer = `process.stdout.write(require('child_process').execFileSync(process.execPath, ['-e', ${JSON.stringify(inner)}]))`;
  for (const code of [inner, outer]) {
    const { stdout, stderr } = spawnSync(process.execPath, ['-e', code], { env, encoding: 'utf8' });
    assert.ok(near(Number(stdout), Date.now() + DAY), `${stdout} ${stderr}`);
  }
});

const replenishing = { mode: 'replenishing', multiple: 3n };
/** Publishes of one wallet as a node with this policy makes them. */
function publishes(policy, costs, before = 0n) {
  let allowance = before;
  return costs.map(cost => {
    const due = dueApproval(policy, cost, allowance);
    allowance = allowanceLeft(due ?? allowance, cost);
    return { wallet: 'a', cost, approvals: due === null ? [] : [due], left: allowance };
  });
}

test('each policy approves what it promises', () => {
  assert.deepEqual(publishes({ mode: 'per-publish' }, [10n, 10n]).map(({ approvals, left }) => [approvals, left]), [[[10n], 0n], [[10n], 0n]]);
  assert.deepEqual(publishes(replenishing, [10n, 10n, 10n, 10n]).map(({ approvals, left }) => [approvals, left]),
    [[[30n], 20n], [[], 10n], [[], 0n], [[30n], 20n]]);
  assert.deepEqual(publishes({ mode: 'unlimited' }, [10n, 10n]).map(({ approvals, left }) => [approvals, left]), [[[EVERYTHING], EVERYTHING], [[], EVERYTHING]]);
  // The shipped numbers: 20 times the cost, again below a tenth of that, which is one approval in 19 publishes.
  const shipped = publishes({ mode: 'replenishing' }, Array(20).fill(10n));
  assert.deepEqual(shipped.flatMap(({ approvals }, i) => (approvals.length ? [i] : [])), [0, 19]);
  assert.throws(() => dueApproval({ mode: 'sometimes' }, 1n, 0n), /no such approval policy/);
});

test('publishes under one policy do not pass for another one', () => {
  const run = publishes(replenishing, [10n, 10n, 10n, 10n]);
  assert.deepEqual(holdToPolicy(replenishing, run, { a: 0n }), { approved: 2, without: 2 });
  assert.throws(() => holdToPolicy({ mode: 'per-publish' }, run, { a: 0n }), /approved \[30\], due \[10\]/);
  assert.throws(() => holdToPolicy({ mode: 'unlimited' }, run, { a: 0n }), /publish 1/);
  assert.throws(() => holdToPolicy(replenishing, publishes({ mode: 'per-publish' }, [10n]), { a: 0n }), /approved \[10\], due \[30\]/);
});

test('it also throws for a wrong rest, a second approval, an unknown wallet, a free publish and none at all', () => {
  const [first] = publishes(replenishing, [10n]);
  assert.throws(() => holdToPolicy(replenishing, [{ ...first, left: 30n }], { a: 0n }), /left an allowance of 30, due 20/);
  assert.throws(() => holdToPolicy(replenishing, [{ ...first, approvals: [30n, 30n] }], { a: 0n }), /approved \[30,30\]/);
  assert.throws(() => holdToPolicy(replenishing, [first], { b: 0n }), /is not known/);
  assert.throws(() => holdToPolicy(replenishing, [{ ...first, cost: 0n }], { a: 0n }), /cost nothing/);
  assert.throws(() => holdToPolicy(replenishing, [], {}), /no publish/);
});
