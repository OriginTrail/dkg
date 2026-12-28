import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { corruptedProofTickLines, readProofTicks } from '../qa/corrupted-proof-ticks.mjs';

// Lines as a Core's daemon.log has them.
const line = (time, tick, detail = '{"kaId":"7","cgId":"1"}') =>
  `2026-12-25 ${time} connect a8b2292f-addc-48f8-bf66-3c87f98af6a9 [DKGAgent] [${tick}] ${detail}`;
const since = Date.parse('2026-12-25T02:00:00') / 1000;

test('counts the ticks since the start and keeps those that ended with corrupted data', () => {
  const text = [
    line('01:59:59', 'rs.tick.data-corrupted'), line('02:00:00', 'rs.tick.submitted'),
    line('02:01:00', 'rs.tick.kc-not-synced'), line('02:02:00', 'rs.tick.data-corrupted', '{"kaId":"9"}'),
    line('02:03:00', 'rs.tick.chain-root-mismatch'), line('02:04:00', 'rs.tick.meta-graph-bug'),
    'a line of something else that quotes [rs.tick.data-corrupted]',
  ].join('\n');
  const { ticks, corrupted } = readProofTicks(text, since);
  assert.equal(ticks, 5);
  assert.deepEqual(corrupted.map(({ at, end }) => [at, end]), [
    ['2026-12-25 02:02:00', 'rs.tick.data-corrupted'], ['2026-12-25 02:03:00', 'rs.tick.chain-root-mismatch'],
    ['2026-12-25 02:04:00', 'rs.tick.meta-graph-bug'],
  ]);
  assert.equal(corrupted[0].detail, '{"kaId":"9"}');
});

test('reads rotated logs too, and a Core without a log or without ticks fails', (t) => {
  const devnetDir = mkdtempSync(join(tmpdir(), 'dkg-proof-ticks-'));
  t.after(() => rmSync(devnetDir, { recursive: true, force: true }));
  const write = (node, name, text) => {
    mkdirSync(join(devnetDir, `node${node}`), { recursive: true });
    writeFileSync(join(devnetDir, `node${node}`, name), text);
  };
  write(1, 'daemon.log', line('02:05:00', 'rs.tick.submitted'));
  write(2, 'daemon.log', line('02:05:00', 'rs.tick.submitted'));
  write(2, 'daemon.log.1', line('02:01:00', 'rs.tick.data-corrupted'));
  write(3, 'daemon.log', 'started');
  const { ok, fail } = corruptedProofTickLines({ devnetDir, cores: 4, sinceSec: since });
  assert.deepEqual(ok, ['PROOF-DATA core node 1: none of its 1 prover log lines reports corrupted data']);
  assert.deepEqual(fail.map((text) => text.split(':')[0]), ['PROOF-DATA core node 2', 'PROOF-DATA core node 3', 'PROOF-DATA core node 4']);
  assert.match(fail[0], /1 proof\(s\) ended with corrupted data/);
});
