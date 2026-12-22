// SPDX-License-Identifier: Apache-2.0
import type { Contract, JsonRpcProvider } from 'ethers';

import type { ReadOpts } from './rpc-read-descriptor.js';
import { isRpcEndpointFailoverEligible } from './evm-adapter-rpc.js';

class RegistrationBlockMismatch extends Error {
  constructor() { super('VM inventory provider has not confirmed the registration block'); }
}
type Anchor = { height: number; hash: string };
export type RegistrationAnchor = Anchor & { replay?: Anchor; confirmed?: boolean };
type Reader = (label: string, fn: (provider: JsonRpcProvider) => Promise<bigint | null>, opts: ReadOpts) => Promise<bigint | null>;

/** Prefer any provider that can verify the observed fork. Once the original
 * height has confirmation depth, an all-empty pass may instead certify a
 * replacement. A missing block, transport error or inconsistent fork cannot. */
export async function readRegistrationCount(read: Reader, storage: Contract, id: bigint,
  blockTag: number, registration: RegistrationAnchor): Promise<bigint> {
  const replacements = new Map<string, bigint>();
  const result = await read('getContextGraphKCCountAtBlock', async provider => {
    const header = async (height: number) => {
      const block = await provider.send('eth_getBlockByNumber', ['0x' + height.toString(16), false]);
      if (blockTag < height || !block?.hash || (block.number != null && Number(block.number) !== height)) {
        throw new RegistrationBlockMismatch();
      }
      return String(block.hash).toLowerCase();
    };
    const verify = async () => {
      const seen = await header(registration.height);
      if (seen === registration.hash.toLowerCase()) return { seen, covered: true };
      const replay = registration.replay;
      if (replay && await header(replay.height) === replay.hash.toLowerCase()) return { seen, covered: true };
      if (!registration.confirmed) throw new RegistrationBlockMismatch();
      return { seen, covered: false, tip: await header(blockTag) };
    };
    const before = await verify();
    const count = BigInt(await (storage.connect(provider) as Contract).getContextGraphKaCount(id, { blockTag }));
    const after = await verify();
    if (before.seen !== after.seen || before.covered !== after.covered || before.tip !== after.tip) {
      throw new RegistrationBlockMismatch();
    }
    if (before.covered) return count;
    replacements.set([before.seen, before.tip, count].join('/'), count);
    return null;
  }, {
    isEmptyResult: value => value === null,
    isRetryable: error => error instanceof RegistrationBlockMismatch || isRpcEndpointFailoverEligible(error),
  });
  if (result !== null) return result;
  if (replacements.size !== 1) throw new RegistrationBlockMismatch();
  return replacements.values().next().value!;
}
