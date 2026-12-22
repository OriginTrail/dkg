// SPDX-License-Identifier: Apache-2.0
import type { Contract, JsonRpcProvider } from 'ethers';

export class RegistrationBlockMismatch extends Error {
  constructor() { super('VM inventory provider has not confirmed the registration block'); }
}
type Anchor = { height: number; hash: string };
export type RegistrationAnchor = Anchor & { replay?: Anchor };

/** Validate the same fork around the count. An older replay of the same KA
 * can replace an orphan only after the original height has confirmation depth.
 * A lagging or inconsistent endpoint is never evidence of a replacement. */
export async function registrationCountOnFork(provider: JsonRpcProvider, storage: Contract,
  id: bigint, blockTag: number, registration: RegistrationAnchor): Promise<bigint> {
  const header = async (height: number) => {
    const block = await provider.send('eth_getBlockByNumber', ['0x' + height.toString(16), false]);
    if (blockTag < height || !block?.hash) throw new RegistrationBlockMismatch();
    return String(block.hash).toLowerCase();
  };
  const verify = async () => {
    const seen = await header(registration.height);
    if (seen !== registration.hash.toLowerCase()) {
      const replay = registration.replay;
      if (!replay || await header(replay.height) !== replay.hash.toLowerCase()) throw new RegistrationBlockMismatch();
    }
    return seen;
  };
  const before = await verify();
  const count = await (storage.connect(provider) as Contract).getContextGraphKaCount(id, { blockTag });
  if (await verify() !== before) throw new RegistrationBlockMismatch();
  return BigInt(count);
}
