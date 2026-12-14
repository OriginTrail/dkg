import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const source = readFileSync(new URL('../../devnet-test-private-inventory-growth.sh', import.meta.url), 'utf8');
const suiteFunction = (name) => {
  const body = source.match(new RegExp(`^${name}\\(\\) \\{\\n[\\s\\S]*?^\\}`, 'm'))?.[0];
  assert.ok(body, `execute the suite's own ${name}`);
  return body;
};
const owedRows = suiteFunction('owed_rows');
const waitOwed = suiteFunction('wait_owed');

const GRAPH = 'private-inventory-growth-1765160000';

/** A marker as the node writes it: one JSON object per owed share, named by a 64-hex key. */
function writeMarker(dir, n, contextGraphId) {
  writeFileSync(join(dir, `${n.toString(16).padStart(64, '0')}.json`), `${JSON.stringify({
    assertionCoordinate: `urn:private-inventory:${n}`,
    authorAddress: '0x00000000000000000000000000000000000000aa',
    contextGraphId,
    sealDigest: n.toString(16).padStart(64, 'f'),
  })}\n`);
}

/**
 * Runs the suite's wait_owed for step 1 against a fake owed-row directory that
 * holds `owed` markers of the graph and one marker for each graph in `others`.
 * The clock is the suite's SECONDS, advanced only by the fake sleep, and every
 * sleep is a poll in which the fake node writes `perPoll` of the graph's rows.
 */
function waitOwedRows(t, { owed = 0, others = [], perPoll = 1, timeout = 300, directory = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'dkg-private-inventory-owed-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, 'owed-share-inventory-v1');
  if (directory) {
    mkdirSync(dir);
    for (let n = 1; n <= owed; n++) writeMarker(dir, n, GRAPH);
    others.forEach((id, i) => writeMarker(dir, 1000 + i, id));
    // The temporary file of an interrupted marker write is never a marker.
    writeFileSync(join(dir, '.interrupted.tmp'), JSON.stringify({ contextGraphId: GRAPH }));
  }
  const result = spawnSync('bash', ['-c', `
    set -euo pipefail
    OWED_DIR="$1"; CG_ID="$2"; HANDOFF_TIMEOUT="$3"; PER_POLL="$4"; POLLS="$5"
    unset SECONDS; SECONDS=0
    say() { echo "say: $*"; }
    fail() { echo "fail: $*"; exit 1; }
    sleep() {
      local written=0 file
      SECONDS=$((SECONDS + $1)); echo poll >> "$POLLS"
      for file in "$OWED_DIR"/*.json; do
        [ "$written" -lt "$PER_POLL" ] || break
        grep -q -F "\\"$CG_ID\\"" "$file" || continue
        rm -f -- "$file"; written=$((written + 1))
      done
    }
    OWED=0; OWED_SECONDS=0
    ${owedRows}
    ${waitOwed}
    wait_owed "step 1"
    echo "owed $OWED, waited $OWED_SECONDS"
  `, 'bash', dir, GRAPH, String(timeout), String(perPoll), join(root, 'polls')], { encoding: 'utf8' });
  const polls = existsSync(join(root, 'polls'))
    ? readFileSync(join(root, 'polls'), 'utf8').split('\n').filter(Boolean).length
    : 0;
  const left = directory ? readdirSync(dir).filter((name) => name.endsWith('.json')).length : 0;
  return { ...result, polls, left };
}

test('with no owed rows the suite goes on at once', (t) => {
  for (const directory of [true, false]) {
    const r = waitOwedRows(t, { directory });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, 'owed 0, waited 0\n');
    assert.equal(r.polls, 0);
  }
});

test('the suite waits until the node has written every owed row', (t) => {
  const r = waitOwedRows(t, { owed: 3 });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, [
    'say: step 1: 3 shares answered before the node could write their inventory rows; waiting for the owed rows',
    'say: step 1: the owed inventory rows were written after 6s',
    'owed 3, waited 6',
    '',
  ].join('\n'));
  assert.equal(r.polls, 3);
  assert.equal(r.left, 0);
});

test("another graph's owed rows are neither counted nor waited for", (t) => {
  const others = [`${GRAPH}0`, 'private-inventory-growth-1765160001', 'other-graph'];
  const idle = waitOwedRows(t, { others });
  assert.equal(idle.status, 0, idle.stderr);
  assert.equal(idle.stdout, 'owed 0, waited 0\n');
  assert.equal(idle.polls, 0);
  const busy = waitOwedRows(t, { owed: 2, others, perPoll: 2 });
  assert.equal(busy.status, 0, busy.stderr);
  assert.match(busy.stdout, /^say: step 1: 2 shares answered before/);
  assert.equal(busy.polls, 1);
  assert.equal(busy.left, others.length);
});

test('a row still owed after the timeout fails the run', (t) => {
  const r = waitOwedRows(t, { owed: 2, perPoll: 0, timeout: 10 });
  assert.equal(r.status, 1);
  assert.equal(r.stdout, [
    'say: step 1: 2 shares answered before the node could write their inventory rows; waiting for the owed rows',
    'fail: step 1: 2 inventory rows were still owed after 10s',
    '',
  ].join('\n'));
  assert.equal(r.polls, 5);
  assert.equal(r.left, 2);
});
