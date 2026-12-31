// SPDX-License-Identifier: Apache-2.0
/** The clean-up reads the rows of an applied list by their digests, and gets what the full proof gives. */
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { computeAuthorCatalogScopeDigestV1, deriveAuthorCatalogScopeFromHeadV1, type SignedControlEnvelopeV1 } from '@origintrail-official/dkg-core';
import { verifyControlEnvelopeIssuerSignatureV1 } from '@origintrail-official/dkg-chain';
import { afterEach, describe, expect, it } from 'vitest';

import { loadExactAppliedCatalogRowsV1, readRfc64AppliedCatalogV1 } from '../src/rfc64/applied-catalog-authority-transition-v1.js';
import type { AppliedCatalogHeadSnapshotV1 } from '../src/rfc64/inventory-v1/index.js';
import { openRfc64PersistenceV1 } from '../src/rfc64/persistence-v1.js';
import { buildFixture } from './support/catalog-row-authorship-fixture.js';

const ends: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const end of ends.splice(0).reverse()) await end(); });

/** A node with an applied list of `rowCount` rows; `without` leaves one of its objects out. */
async function applied(rowCount: number, without?: 'directory' | 'bucket') {
  const list = await buildFixture({ mode: 'direct', rowCount });
  const directory = await mkdtemp(join(tmpdir(), 'dkg-applied-list-'));
  const persistence = await openRfc64PersistenceV1(directory, { yieldAfterPurgeBatch: async () => undefined });
  ends.push(() => rm(directory, { recursive: true, force: true }), () => persistence.close());
  const { controlObjects } = persistence;
  for (const name of ['delegation', 'head', 'directory', 'bucket'] as const) {
    const envelope: SignedControlEnvelopeV1 = list[name];
    if (name !== without) await controlObjects.stageVerifiedObjects([{ envelope, issuerSignature: await verifyControlEnvelopeIssuerSignatureV1(envelope) }]);
  }
  const scope = deriveAuthorCatalogScopeFromHeadV1(list.head.payload);
  const appliedHead = {
    currentCatalogHeadDigest: list.head.objectDigest, catalogScopeDigest: computeAuthorCatalogScopeDigestV1(scope), authorAddress: scope.authorAddress,
    catalogVersion: list.head.payload.version, inventoryRowCount: list.head.payload.totalRows,
  } as AppliedCatalogHeadSnapshotV1;
  const fileOf = async ({ objectDigest }: { objectDigest: string }) => {
    const files = await readdir(directory, { recursive: true });
    return join(directory, files.find(file => file.includes(objectDigest.slice(2)) && file.includes('objects') && !file.includes('signatures'))!);
  };
  return { list, scope, controlObjects, fileOf, read: async () => (await readRfc64AppliedCatalogV1({ controlObjects, appliedHead })).readRows() };
}

describe('the rows of an applied list', () => {
  it('are the ones that the full proof gives', async () => {
    const { list, scope, controlObjects, read } = await applied(3);
    const head = await controlObjects.getVerifiedObjectByDigest({ objectDigest: list.head.objectDigest as never, verifyIssuerSignature: verifyControlEnvelopeIssuerSignatureV1 });
    const proven = await loadExactAppliedCatalogRowsV1(controlObjects, head!, scope, verifyControlEnvelopeIssuerSignatureV1);
    expect(proven).toHaveLength(3);
    expect(await read()).toEqual(proven);
  });

  it.each(['directory', 'bucket'] as const)('are not given when the %s is missing', async (name) => {
    await expect((await applied(2, name)).read()).rejects.toThrow('missing');
  });

  it.each(['directory', 'bucket'] as const)('are not given when the file of the %s has changed', async (name) => {
    const { list, fileOf, read } = await applied(2);
    const { signature: _signature, objectDigest: _objectDigest, ...content } = list[name] as SignedControlEnvelopeV1;
    await writeFile(await fileOf(list[name]), JSON.stringify({ ...content, payload: { ...content.payload as object, era: '1' } }));
    await expect(read()).rejects.toThrow('canonical');
  });
});
