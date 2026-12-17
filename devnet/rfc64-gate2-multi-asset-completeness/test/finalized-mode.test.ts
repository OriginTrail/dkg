import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assertFinalizedReady, finalizedReady, finalizedEnvironment, parseFinalizedMode, type FinalizedMode } from '../finalized-mode.ts';

const mode = {
  kind: 'vm',
  accessPolicy: 1,
  assets: [{ assertionRoot: '0x' + '12'.repeat(32), assertionVersion: '1',
    authorAddress: '0x' + '11'.repeat(20), kaId: '1' }],
  contextGraphId: 'scope',
  nameHash: '0x' + 'aa'.repeat(32),
  onChainContextGraphId: '2',
} as const satisfies FinalizedMode;

test('a disabled child cannot inherit finalized VM authority', () => {
  const env = { ...finalizedEnvironment(mode), ...finalizedEnvironment({ kind: 'off' }) };
  assert.deepEqual(parseFinalizedMode(env.DKG_RFC64_GATE2_FINALIZED_VM_CONFIG), { kind: 'off' });
});

test('public and private receiver inputs round trip through canonical validation', () => {
  for (const accessPolicy of [0, 1] as const) {
    const { kind, ...config } = { ...mode, accessPolicy };
    const env = finalizedEnvironment({ kind, ...config });
    assert.deepEqual(parseFinalizedMode(env.DKG_RFC64_GATE2_FINALIZED_VM_CONFIG), { kind, config });
  }
});

test('rejects ambiguous, malformed and oversized inputs', () => {
  for (const input of [{}, { ...mode, kind: 'off' }, { ...mode, assets: [] },
    { ...mode, accessPolicy: undefined }, { ...mode, kind: 'unknown' }]) {
    assert.throws(() => parseFinalizedMode(JSON.stringify(input)));
  }
  assert.throws(() => parseFinalizedMode(' '.repeat(1_000_001)));
});

test('ready requires the expected runtime and a consistent compatibility flag', () => {
  for (const kind of ['off', 'vm'] as const) {
    const ready = finalizedReady(kind);
    assert.deepEqual(ready, { finalizedRuntimeKind: kind, finalizedVmRuntime: kind === 'vm' });
    assertFinalizedReady(ready, kind);
    assert.throws(() => assertFinalizedReady({ finalizedVmRuntime: kind === 'vm' }, kind));
    assert.throws(() => assertFinalizedReady({ ...ready, finalizedVmRuntime: kind !== 'vm' }, kind));
    assert.throws(() => assertFinalizedReady(ready, kind === 'vm' ? 'off' : 'vm'));
  }
});
