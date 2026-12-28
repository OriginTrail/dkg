// SPDX-License-Identifier: Apache-2.0

/** A published asset is reopened as an empty draft: what stays, what goes, and which assets are refused. */
import { describe, expect, it } from 'vitest';
import { AGENT, CG, DKG, ENTITY_1, ENTITY_3, NAME, SCHEMA, key, makePublisher, q, seedDirtyDraft, seedShared } from './_helpers/assertion-pull.js';
import { META, allRows, publishedAsset, setValues } from './_helpers/published-asset.js';

type Published = Awaited<ReturnType<typeof publishedAsset>>;
const INTEGER = 'http://www.w3.org/2001/XMLSchema#integer';
const sorted = (quads: Parameters<typeof key>[0][]) => quads.map(key).sort();
const valuesOf = async ({ store, lifecycle }: Published, field: string) => (await allRows(store))
  .filter(row => row.graph === META && row.subject === lifecycle && row.predicate === `${DKG}${field}`).map(row => row.object);

describe('reopening a published asset as an empty draft', () => {
  it.each([undefined, 'notes'])('keeps the identity, the version and the published copy (sub-graph %s)', async subGraphName => {
    const asset = await publishedAsset({ subGraphName });
    const { publisher, store, kaUal, vmGraph } = asset;
    const kept = async () => (await allRows(store)).filter(row => row.graph === vmGraph || row.subject.startsWith(kaUal));
    const identity = async () => Promise.all(['kaId', 'reservedUal', 'assertionVersion', 'contentScopeVersion', 'vmCurrentAssertion']
      .map(field => valuesOf(asset, field)));
    const before = { kept: await kept(), identity: await identity() };
    expect(before.kept.length).toBeGreaterThan(asset.publicQuads.length);
    expect(before.identity.map(values => values.length)).toEqual([1, 1, 1, 1, 1]);

    expect(await publisher.assertionReopenEmpty(CG, NAME, AGENT, subGraphName)).toEqual({ kaUal, assertionVersion: '1' });

    expect({ kept: await kept(), identity: await identity() }).toEqual(before);
    expect(await valuesOf(asset, 'state')).toEqual(['"created"']);
    expect(await valuesOf(asset, 'memoryLayer')).toEqual(['"WM"']);
    expect(await publisher.assertionQuery(CG, NAME, AGENT, subGraphName)).toEqual([]);
    expect(await publisher.assertionQueryPrivate(CG, NAME, AGENT, subGraphName)).toEqual([]);
    // The draft takes content again: the seal of the published version no longer holds it.
    await publisher.assertionWrite(CG, NAME, AGENT, [q(ENTITY_3, SCHEMA, '"Carol"')], subGraphName);
    expect(sorted(await publisher.assertionQuery(CG, NAME, AGENT, subGraphName))).toEqual([key(q(ENTITY_3, SCHEMA, '"Carol"'))]);
  });

  it('drops an older draft, public and private', async () => {
    const { publisher, store } = await publishedAsset();
    await seedDirtyDraft(publisher, store, [q(ENTITY_3, SCHEMA, '"left over"')], [q(ENTITY_3, 'urn:test:secret', '"left over"')]);
    expect(await publisher.assertionQuery(CG, NAME, AGENT)).toHaveLength(1);
    expect(await publisher.assertionQueryPrivate(CG, NAME, AGENT)).toHaveLength(1);
    await publisher.assertionReopenEmpty(CG, NAME, AGENT);
    expect((await allRows(store)).filter(row => row.object === '"left over"')).toEqual([]);
  });

  it('keeps the seal of the published version, so its content can still be reopened and verified', async () => {
    const { publisher, publicQuads, privateQuads, kaUal } = await publishedAsset();
    await publisher.assertionReopenEmpty(CG, NAME, AGENT);
    expect(await publisher.assertionPullFrom(CG, NAME, AGENT, 'vm')).toMatchObject({ kaUal, assertionVersion: '1' });
    expect(sorted(await publisher.assertionQuery(CG, NAME, AGENT))).toEqual(sorted(publicQuads));
    expect(sorted(await publisher.assertionQueryPrivate(CG, NAME, AGENT))).toEqual(sorted(privateQuads));
  });

  it('reopens an asset whose published copy no longer matches its seal, and takes nothing from the copy', async () => {
    const { publisher, store, kaUal, vmGraph } = await publishedAsset();
    await store.deleteByPattern({ graph: vmGraph, subject: ENTITY_1, predicate: SCHEMA });
    await store.insert([q(ENTITY_1, SCHEMA, '"changed"', vmGraph)]);
    await expect(publisher.assertionPullFrom(CG, NAME, AGENT, 'vm')).rejects.toThrow('Merkle mismatch');
    expect(await publisher.assertionReopenEmpty(CG, NAME, AGENT)).toEqual({ kaUal, assertionVersion: '1' });
    expect((await allRows(store)).filter(row => row.object === '"changed"').map(row => row.graph)).toEqual([vmGraph]);
  });

  it('goes by the confirmed record when that is newer than the pointer, and does not keep an older seal for it', async () => {
    const { publisher, store, kaUal } = await publishedAsset();
    await setValues(store, kaUal, `${DKG}assertionVersion`, [`"4"^^<${INTEGER}>`]);
    await setValues(store, kaUal, `${DKG}merkleRoot`, [`"0x${'ee'.repeat(32)}"`]);
    expect(await publisher.assertionReopenEmpty(CG, NAME, AGENT)).toEqual({ kaUal, assertionVersion: '4' });
    await expect(publisher.assertionPullFrom(CG, NAME, AGENT, 'vm')).rejects.toMatchObject({ code: 'UNSEALED_PULL_FROM_BLOCKED' });
  });

  const root = (byte: string) => `"${byte.repeat(32)}"`;
  const notPublished = { code: 'KA_REOPEN_NOT_PUBLISHED' };
  it.each([
    ['no published pointer', 'lifecycle', 'vmCurrentAssertion', [], { ...notPublished, message: expect.stringContaining('exactly one vmCurrentAssertion') }],
    ['two published pointers', 'lifecycle', 'vmCurrentAssertion', [root('ab'), root('cd')], notPublished],
    ['a pointer that is no root', 'lifecycle', 'vmCurrentAssertion', ['"latest"'], { ...notPublished, message: expect.stringContaining('not a Merkle root') }],
    ['a share that stopped halfway', 'lifecycle', 'memoryLayer', ['"WM"'], { code: 'KA_PROMOTE_RECOVERY_REQUIRED' }],
    ['no version', 'lifecycle', 'assertionVersion', [], notPublished],
    ['the reservation of another number', 'lifecycle', 'reservedUal', [`"did:dkg:31337/${AGENT}/999"`], { ...notPublished, message: expect.stringContaining('names another asset') }],
    ['the reservation of another owner', 'lifecycle', 'reservedUal', (ual: string) => [`"${ual.replace(AGENT, `0x${'22'.repeat(20)}`)}"`], notPublished],
    ['two numbers', 'lifecycle', 'kaId', [`"1"^^<${INTEGER}>`, `"2"^^<${INTEGER}>`], { code: 'KA_WM_LIFECYCLE_CORRUPT' }],
    ['content of the older kind', 'lifecycle', 'contentScopeVersion', [`"1"^^<${INTEGER}>`], { name: 'LegacyKnowledgeAssetReadOnlyError' }],
    ['a record that is not confirmed', 'record', 'status', ['"tentative"'], { ...notPublished, message: expect.stringContaining('no confirmed record') }],
  ] as const)('refuses an asset with %s, and writes nothing', async (_what, where, field, objects, error) => {
    const { publisher, store, kaUal, lifecycle } = await publishedAsset();
    await setValues(store, where === 'record' ? kaUal : lifecycle, `${DKG}${field}`, typeof objects === 'function' ? objects(kaUal) : objects);
    const before = await allRows(store);
    await expect(publisher.assertionReopenEmpty(CG, NAME, AGENT)).rejects.toMatchObject(error);
    expect(await allRows(store)).toEqual(before);
  });

  it('refuses an asset whose confirmed record belongs to another sub-graph, and writes nothing', async () => {
    const { publisher, store, kaUal, vmGraph } = await publishedAsset();
    await setValues(store, kaUal, `${DKG}subGraphName`, ['"notes"']);
    await setValues(store, kaUal, `${DKG}assertionGraph`, [vmGraph.replace('/_verifiable_memory', '/notes/_verifiable_memory')]);
    const before = await allRows(store);
    await expect(publisher.assertionReopenEmpty(CG, NAME, AGENT)).rejects.toMatchObject(notPublished);
    expect(await allRows(store)).toEqual(before);
  });

  it('refuses an asset that already has a newer draft, and keeps that draft', async () => {
    const { publisher, store } = await publishedAsset();
    await publisher.assertionReopenEmpty(CG, NAME, AGENT);
    await publisher.assertionWrite(CG, NAME, AGENT, [q(ENTITY_3, SCHEMA, '"Carol"')]);
    const before = await allRows(store);
    await expect(publisher.assertionReopenEmpty(CG, NAME, AGENT)).rejects.toMatchObject({
      ...notPublished, message: expect.stringContaining('latest version is not published') });
    expect(await allRows(store)).toEqual(before);
  });

  it('refuses a share that is not published yet, and a name without an asset, and writes nothing', async () => {
    const { publisher, store } = await makePublisher();
    await expect(publisher.assertionReopenEmpty(CG, NAME, AGENT)).rejects.toMatchObject(notPublished);
    expect(await allRows(store)).toEqual([]);
    await seedShared(publisher, store);
    const before = await allRows(store);
    await expect(publisher.assertionReopenEmpty(CG, NAME, AGENT)).rejects.toMatchObject(notPublished);
    expect(await allRows(store)).toEqual(before);
  });
});
