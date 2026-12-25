// SPDX-License-Identifier: Apache-2.0

/**
 * An import replaces the draft of the asset it names. These run the real handler over a real publisher and store, for an
 * asset in each state of its life: a finished asset is left exactly as it was.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ExtractionPipelineRegistry, assertionLifecycleUri, contextGraphAssertionUri, contextGraphSharedMemoryMetaUri } from '@origintrail-official/dkg-core';
import { handleKaImportFile } from '../src/daemon/routes/knowledge-assets-import.js';
import type { RequestContext } from '../src/daemon/routes/context.js';
import type { ExtractionStatusRecord } from '../src/extraction-status.js';
import { FileStore } from '../src/file-store.js';
import { AGENT, CG, DKG, ENTITY_1, NAME, SCHEMA, key, makePublisher, q, seedShared } from '../../publisher/test/_helpers/assertion-pull.js';
import { allRows, publishedAsset, setValues } from '../../publisher/test/_helpers/published-asset.js';
import { finalizeRootlessAssertionForTest } from '../../publisher/test/_helpers/rootless-lifecycle.js';
import { BOUNDARY, buildMultipart } from './import-file-test-helpers.js';
import { requestAuthentication } from './_helpers/request-authentication.js';

type Asset = Pick<Awaited<ReturnType<typeof makePublisher>>, 'publisher' | 'store'>;
const ASSERTION = contextGraphAssertionUri(CG, AGENT, NAME);
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanups.splice(0)) await close(); });

const finalize = (asset: Asset) => finalizeRootlessAssertionForTest({ ...asset, contextGraphId: CG, name: NAME, agentAddress: AGENT });
async function draft(): Promise<Asset> {
  const asset = await makePublisher();
  await asset.publisher.assertionCreate(CG, NAME, AGENT);
  await asset.publisher.assertionWrite(CG, NAME, AGENT, [q(ENTITY_1, SCHEMA, '"Alice"')]);
  return asset;
}
async function finalized(): Promise<Asset> { const asset = await draft(); await finalize(asset); return asset; }
async function shared(): Promise<Asset> { const asset = await makePublisher(); await seedShared(asset.publisher, asset.store); return asset; }
async function discarded(): Promise<Asset> { const asset = await draft(); await asset.publisher.assertionDiscard(CG, NAME, AGENT); return asset; }
async function publishedWithNewerDraft(): Promise<Asset> {
  const asset = await publishedAsset();
  await asset.publisher.assertionPullFrom(CG, NAME, AGENT, 'vm');
  await finalizeRootlessAssertionForTest({ ...asset, contextGraphId: CG, name: NAME, agentAddress: AGENT, assertionVersion: 2 });
  return asset;
}
async function publishedDraftDiscarded(): Promise<Asset> {
  const asset = await publishedWithNewerDraft();
  await asset.publisher.assertionDiscard(CG, NAME, AGENT);
  return asset;
}
/** A share after its time limit: the clean-up of shared memory has removed it, and its record is left. */
async function expired(): Promise<Asset> {
  const asset = await makePublisher();
  const { sharedGraphUri } = await seedShared(asset.publisher, asset.store);
  await asset.store.dropGraph(sharedGraphUri);
  await asset.store.dropGraph(contextGraphSharedMemoryMetaUri(CG));
  return asset;
}
async function olderKind(): Promise<Asset> {
  const asset = await draft();
  await setValues(asset.store, assertionLifecycleUri(CG, AGENT, NAME), `${DKG}contentScopeVersion`, []);
  return asset;
}

const MARKDOWN = { filename: 'report.md', contentType: 'text/markdown', content: Buffer.from('# New report\n\nNew content.') };
const IMAGE = { filename: 'photo.png', contentType: 'image/png', content: Buffer.from('not read') };

async function importer({ publisher, store }: Asset) {
  const directory = await mkdtemp(join(tmpdir(), 'dkg-import-finished-'));
  cleanups.push(async () => { await store.close(); await rm(directory, { recursive: true, force: true }); });
  const fileStore = new FileStore(directory);
  const put = vi.spyOn(fileStore, 'put');
  const extractionStatus = new Map<string, ExtractionStatusRecord>();
  const assertionImportLocks = new Map<string, Promise<void>>();
  const extractionRegistry = new ExtractionPipelineRegistry();
  const emitMemoryGraphChanged = vi.fn();
  type Options = { agentAddress: string; subGraphName?: string; onlyTell?: boolean };
  // Like the node's own, a create gives up a share that has expired.
  const releaseExpiredShare = vi.fn((contextGraphId: string, name: string, { agentAddress, subGraphName, onlyTell }: Options) =>
    publisher.releaseExpiredShare(contextGraphId, name, agentAddress, new Date(Date.now() + 60_000), subGraphName, { onlyTell }));
  const create = vi.fn(async (contextGraphId: string, name: string, options: Options) => {
    await releaseExpiredShare(contextGraphId, name, options);
    return publisher.assertionCreate(contextGraphId, name, options.agentAddress, options.subGraphName);
  });
  const run = async (file = MARKDOWN) => {
    const response = { status: 0, body: '' };
    await handleKaImportFile({
      req: { headers: { 'content-type': `multipart/form-data; boundary=${BOUNDARY}` },
        __dkgPrebufferedBody: buildMultipart([{ kind: 'text', name: 'contextGraphId', value: CG }, { kind: 'file', name: 'file', ...file }]) },
      res: { writeHead: (status: number) => { response.status = status; }, end: (body: string) => { response.body = body; } },
      agent: { peerId: 'import-test', store, publisher,
        probeContextGraphWritePreflight: async () => ({ storeAvailable: true, exists: true, hasLocalContent: true,
          declarationFound: true, accessPolicy: 'public', callerAuthorized: true }),
        assertion: { create, releaseExpiredShare } },
      extractionRegistry, fileStore, extractionStatus, assertionImportLocks, emitMemoryGraphChanged, requestAgentAddress: AGENT,
      authentication: requestAuthentication({ kind: 'anonymous', mode: 'disabled' }),
    } as unknown as RequestContext, NAME);
    return { status: response.status, body: JSON.parse(response.body) };
  };
  return { run, put, create, releaseExpiredShare, extractionStatus, assertionImportLocks, extractionRegistry, emitMemoryGraphChanged };
}

const REOPEN = { code: 'KA_WM_LIFECYCLE_REQUIRED', error: expect.stringContaining('reopen it with wm/pull-from') };
const SEALED = { code: 'KA_ASSERTION_ALREADY_FINALIZED', error: expect.stringContaining('discard it if it was never shared, or reopen') };
const OLDER = { code: 'LEGACY_KA_READ_ONLY', error: expect.stringContaining('import the file under another name') };

describe('importing a file under the name of an existing asset', () => {
  it.each([
    ['finalized', finalized, SEALED],
    ['shared', shared, REOPEN],
    ['published', publishedAsset, REOPEN],
    ['published, with a finalized newer draft', publishedWithNewerDraft, SEALED],
    ['published, and its newer draft was discarded', publishedDraftDiscarded, REOPEN],
    ['of an older kind', olderKind, OLDER],
  ] as const)('changes nothing when the asset is %s, and answers like a write', async (_state, seed, answer) => {
    const asset = await seed();
    const before = await allRows(asset.store);
    expect(before.length).toBeGreaterThan(0);
    const importing = await importer(asset);
    const earlier: ExtractionStatusRecord = { status: 'completed', fileHash: 'keccak256:earlier', detectedContentType: 'text/markdown',
      pipelineUsed: 'text/markdown', tripleCount: 1, startedAt: new Date().toISOString() };
    for (const [file, status] of [[MARKDOWN, undefined], [IMAGE, undefined], [MARKDOWN, earlier]] as const) {
      if (status) importing.extractionStatus.set(ASSERTION, status);
      expect(await importing.run(file)).toEqual({ status: 409, body: expect.objectContaining(answer) });
      expect(importing.extractionStatus.get(ASSERTION)).toEqual(status);
    }
    await expect(asset.publisher.assertionWrite(CG, NAME, AGENT, [q(ENTITY_1, SCHEMA, '"Bob"')])).rejects.toMatchObject({ code: answer.code });
    expect(await allRows(asset.store)).toEqual(before);
    expect(importing.put).not.toHaveBeenCalled();
    expect(importing.emitMemoryGraphChanged).not.toHaveBeenCalled();
    expect(importing.assertionImportLocks.size).toBe(0);
  });

  it('leaves a shared asset that its author can still reopen, and then import into', async () => {
    const asset = await makePublisher();
    const { publicQuads } = await seedShared(asset.publisher, asset.store);
    const importing = await importer(asset);
    expect((await importing.run()).status).toBe(409);
    expect(await asset.publisher.assertionPullFrom(CG, NAME, AGENT, 'swm')).toMatchObject({ seededPublic: publicQuads.length });
    expect((await asset.publisher.assertionQuery(CG, NAME, AGENT)).map(key).sort()).toEqual(publicQuads.map(key).sort());
    expect((await importing.run()).status).toBe(200);
    const contents = await asset.publisher.assertionQuery(CG, NAME, AGENT);
    expect(contents.length).toBeGreaterThan(0);
    expect(contents.map(key)).not.toContain(key(publicQuads[0]!));
  });

  it.each([
    ['a draft', draft],
    ['a discarded asset', discarded],
    ['a new name', makePublisher],
    ['an expired share', expired],
  ] as const)('still takes a file over %s', async (_state, seed) => {
    const onlyStored = await importer(await seed());
    expect(await onlyStored.run(IMAGE)).toMatchObject({ status: 200, body: { extraction: { status: 'skipped' } } });
    const asset = await seed();
    const importing = await importer(asset);
    expect(await importing.run()).toMatchObject({ status: 200, body: { extraction: { status: 'completed' } } });
    expect(await importing.run(IMAGE)).toMatchObject({ status: 200, body: { extraction: { status: 'skipped' } } });
    expect(await importing.run()).toMatchObject({ status: 200, body: { extraction: { status: 'completed' } } });
    const contents = await asset.publisher.assertionQuery(CG, NAME, AGENT);
    expect(contents.length).toBeGreaterThan(0);
    expect(contents.some((quad) => quad.object === '"Alice"')).toBe(false);
  });

  it('leaves an expired share alone while the import can still fail, and when the node cannot tell that it expired', async () => {
    const asset = await expired();
    const importing = await importer(asset);
    const before = await allRows(asset.store);
    importing.put.mockRejectedValueOnce(new Error('the disk is full'));
    expect((await importing.run()).status).toBe(500);
    importing.releaseExpiredShare.mockRejectedValueOnce(new Error('the store went away'));
    expect(await importing.run()).toEqual({ status: 409, body: expect.objectContaining({ code: 'KA_PROMOTE_RECOVERY_REQUIRED' }) });
    expect(await allRows(asset.store)).toEqual(before);
    expect(importing.create).not.toHaveBeenCalled();
  });

  // Like the node's own finalize, this one takes its turn with the asset's other changes.
  const finalizeInTurn = (asset: Asset) => asset.publisher.prepareAssertionShareSeal(CG, NAME, AGENT, undefined, () => finalize(asset));

  it.each([['read', MARKDOWN], ['only stored', IMAGE]])('refuses the import when the asset is finalized just before the create (file %s)', async (_what, file) => {
    const asset = await draft();
    const importing = await importer(asset);
    let before: Awaited<ReturnType<typeof allRows>> = [];
    const create = importing.create.getMockImplementation()!;
    importing.create.mockImplementationOnce(async (...args) => {
      await finalizeInTurn(asset);
      before = await allRows(asset.store);
      return create(...args);
    });
    expect(await importing.run(file)).toEqual({ status: 409, body: expect.objectContaining(SEALED) });
    expect(before.length).toBeGreaterThan(0);
    expect(await allRows(asset.store)).toEqual(before);
    expect(importing.extractionStatus.size).toBe(0);
  });

  it('lets a finalize wait while the draft is replaced, and it then seals the new contents', async () => {
    const asset = await draft();
    const importing = await importer(asset);
    const drop = asset.store.dropGraph.bind(asset.store);
    let finalizing: ReturnType<typeof finalize> | undefined;
    vi.spyOn(asset.store, 'dropGraph').mockImplementationOnce(async (graph) => {
      finalizing = finalizeInTurn(asset);
      await new Promise((resolve) => setTimeout(resolve, 50));
      return drop(graph);
    });
    expect((await importing.run()).status).toBe(200);
    const { publicQuads } = await finalizing!;
    expect(publicQuads.length).toBeGreaterThan(0);
    expect(publicQuads.map((quad) => quad.object)).not.toContain('"Alice"');
    await expect(asset.publisher.assertionWrite(CG, NAME, AGENT, [q(ENTITY_1, SCHEMA, '"Bob"')])).rejects.toMatchObject({ code: SEALED.code });
  });

  it('refuses the import when the asset is finalized while its file is read, and a second import that waited', async () => {
    const asset = await draft();
    const importing = await importer(asset);
    let before: Awaited<ReturnType<typeof allRows>> = [];
    importing.extractionRegistry.register({
      contentTypes: ['application/pdf'],
      extract: async () => { await finalize(asset); before = await allRows(asset.store); return { mdIntermediate: '# Read' }; },
    });
    const answers = await Promise.all([
      importing.run({ filename: 'report.pdf', contentType: 'application/pdf', content: Buffer.from('pdf') }),
      importing.run(IMAGE),
    ]);
    expect(answers).toEqual([1, 2].map(() => ({ status: 409, body: expect.objectContaining(SEALED) })));
    expect(before.length).toBeGreaterThan(0);
    expect(await allRows(asset.store)).toEqual(before);
    expect(importing.put.mock.calls.map(([, type]) => type)).not.toContain('image/png');
    expect(importing.extractionStatus.size).toBe(0);
    expect(importing.assertionImportLocks.size).toBe(0);
  });
});
