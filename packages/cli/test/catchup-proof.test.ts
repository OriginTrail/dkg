import { expect, it } from 'vitest';
import * as cliProof from '../src/catchup-proof.js';
import * as canonicalProof from '@origintrail-official/dkg-agent/dist/sync/catchup-proof.js';

it('preserves the CLI proof facade as the canonical agent implementation', () => {
  expect(Object.keys(cliProof).sort()).toEqual(Object.keys(canonicalProof).sort());
  for (const key of Object.keys(canonicalProof) as Array<keyof typeof canonicalProof>) {
    expect(cliProof[key]).toBe(canonicalProof[key]);
  }
});
