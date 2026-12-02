import { expect, it } from 'vitest';
import { OwedPublicShares, OWED_PUBLIC_SHARE_TTL_MS } from '../src/swm/owed-public-shares.js';

it('warns only for expired shares with no confirmed holder, even in a mixed expiry pass', async () => {
  let now = 0;
  const warnings: string[] = [];
  const infos: string[] = [];
  const store = new OwedPublicShares({
    isPublic: async () => true, holderPeers: async () => [], ownerPeers: async () => [],
    resign: async share => share.wire, send: async () => 'delivered', isOpen: () => true,
    logWarn: message => warnings.push(message), logInfo: message => infos.push(message),
  }, { now: () => now, schedule: () => ({ cancel() {} }) });
  for (const holder of [true, false]) store.owe({
    shareOperationId: holder ? 'no-holder' : 'owner-only', contextGraphId: 'graph', subGraphName: null,
    message: new Uint8Array([1]), wire: new Uint8Array([2]), signedAt: now, signer: null,
    holder, owner: true,
  });
  now += OWED_PUBLIC_SHARE_TTL_MS;
  await store.tick();
  expect(store.size).toBe(0);
  expect(warnings).toEqual([expect.stringContaining('op=no-holder')]);
  expect(infos).toEqual([expect.stringContaining('op=owner-only')]);
  expect(warnings[0]).not.toContain('op=owner-only');
  expect(infos[0]).not.toContain('op=no-holder');
  store.close();
});
