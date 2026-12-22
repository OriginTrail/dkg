// SPDX-License-Identifier: Apache-2.0
import type { Contract, JsonRpcProvider } from 'ethers';

import type { ReadOpts } from './rpc-read-descriptor.js';
import { isRpcEndpointFailoverEligible } from './evm-adapter-rpc.js';

class RegistrationBlockMismatch extends Error {
  constructor() { super('VM inventory provider has not confirmed the registration block'); }
}
import type { RegistrationCountPolicy } from './registration-count-policy.js';

type Evidence = { seen: string; covered: boolean; tip?: string };
type Attempt = Evidence & { count: bigint };
type Reader = (label: string, fn: (provider: JsonRpcProvider) => Promise<Attempt>, opts: ReadOpts) => Promise<Attempt>;

/** Prefer any provider that can verify the observed fork. Once the original
 * height has confirmation depth, an all-empty pass may instead certify a
 * replacement. A missing block, transport error or inconsistent fork cannot. */
export async function readRegistrationCount(read: Reader, storage: Contract, id: bigint,
  blockTag: number, registration: RegistrationCountPolicy): Promise<bigint> {
  const replacements: Attempt[] = [];
  const result = await read('getContextGraphKCCountAtBlock', async provider => {
    const header = async (height: number) => {
      const block = await provider.send('eth_getBlockByNumber', ['0x' + height.toString(16), false]);
      if (blockTag < height || !block?.hash || (block.number != null && Number(block.number) !== height)) {
        throw new RegistrationBlockMismatch();
      }
      return String(block.hash).toLowerCase();
    };
    const verify = async (): Promise<Evidence> => {
      if (registration.mode === 'pinned') return { seen: await header(blockTag), covered: true };

      const seen = await header(registration.height);
      if (seen === registration.hash.toLowerCase()) return { seen, covered: true };
      if (registration.mode === 'match') throw new RegistrationBlockMismatch();
      const replay = registration.replay;
      if (replay && await header(replay.height) === replay.hash.toLowerCase()) return { seen, covered: true };
      return { seen, covered: false, tip: await header(blockTag) };
    };
    const before = await verify();
    const bound = storage.connect(provider) as Contract;
    const compareAt = registration.compareAt;
    const tip = compareAt === undefined ? undefined : await header(blockTag);
    const count = BigInt(await bound.getContextGraphKaCount(id, { blockTag }));
    if (compareAt !== undefined) {
      // A stale provider cannot veto a lower canonical count at another endpoint.
      const previous = BigInt(await bound.getContextGraphKaCount(id, { blockTag: compareAt }));
      if (compareAt > blockTag || previous < 0n || count < previous || tip !== await header(blockTag)) {
        throw new RegistrationBlockMismatch();
      }
    }
    const after = await verify();
    if (before.seen !== after.seen || before.covered !== after.covered || before.tip !== after.tip) {
      throw new RegistrationBlockMismatch();
    }
    return { ...before, count };
  }, {
    isEmptyResult: value => {
      const attempt = value as Attempt;
      if (attempt.covered) return false;
      replacements.push(attempt);
      return true;
    },
    isRetryable: error => error instanceof RegistrationBlockMismatch || isRpcEndpointFailoverEligible(error),
  });
  if (result.covered) return result.count;
  if (!replacements.length || replacements.some(v =>
    v.seen !== result.seen || v.tip !== result.tip || v.count !== result.count)) throw new RegistrationBlockMismatch();
  return result.count;
}
