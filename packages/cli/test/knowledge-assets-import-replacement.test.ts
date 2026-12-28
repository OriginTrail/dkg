// SPDX-License-Identifier: Apache-2.0
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OxigraphStore, type Quad } from '@origintrail-official/dkg-storage';
import { ExtractionPipelineRegistry, MemoryLayer, contextGraphAssertionUri, contextGraphLayerUri, contextGraphMetaUri } from '@origintrail-official/dkg-core';
import { assertionScopedGraphUri } from '@origintrail-official/dkg-publisher';
import { handleKaImportFile } from '../src/daemon/routes/knowledge-assets-import.js';
import type { RequestContext } from '../src/daemon/routes/context.js';
import { FileStore } from '../src/file-store.js';
import { BOUNDARY, buildMultipart } from './import-file-test-helpers.js';
import { requestAuthentication } from './_helpers/request-authentication.js';

const CG = 'import-replacement';
const AUTHOR = '0x1111111111111111111111111111111111111111';
const NAME = 'report';
const ROOT = `did:dkg:context-graph:${CG}/_working_memory/${AUTHOR}/1`;
const CHILD = assertionScopedGraphUri(ROOT, 'urn:source:named');
const META = contextGraphMetaUri(CG);
const ASSERTION = contextGraphAssertionUri(CG, AUTHOR, NAME);
const prior: Quad[] = [
  { subject: 'urn:old:root', predicate: 'urn:p', object: '"old root"', graph: ROOT },
  { subject: 'urn:old:child', predicate: 'urn:p', object: '"old named"', graph: CHILD },
  { subject: ASSERTION, predicate: 'http://dkg.io/ontology/sourceFileHash', object: '"old hash"', graph: META },
];
const unrelated: Quad = { subject: 'urn:other:asset', predicate: 'urn:p', object: '"keep"', graph: META };
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { vi.restoreAllMocks(); for (const close of cleanups.splice(0)) await close(); });

async function fixture(file = { filename: 'report.md', contentType: 'text/markdown', content: Buffer.from('# New report\n\nNew content.') }, draftGraph = ROOT) {
  const directory = await mkdtemp(join(tmpdir(), 'dkg-import-replacement-'));
  const store = new OxigraphStore();
  cleanups.push(async () => { await store.close(); await rm(directory, { recursive: true, force: true }); });
  await store.insert([...prior, unrelated]);
  const response = { status: 0, body: '' };
  const ctx = {
    req: { headers: { 'content-type': `multipart/form-data; boundary=${BOUNDARY}` },
      __dkgPrebufferedBody: buildMultipart([
        { kind: 'text', name: 'contextGraphId', value: CG },
        { kind: 'file', name: 'file', ...file },
      ]) },
    res: { writeHead: (status: number) => { response.status = status; }, end: (body: string) => { response.body = body; } },
    agent: { peerId: 'import-test', store,
      probeContextGraphWritePreflight: async () => ({ storeAvailable: true, exists: true, hasLocalContent: true,
        declarationFound: true, accessPolicy: 'public', callerAuthorized: true }),
      assertion: { create: async () => ASSERTION }, publisher: { wmGraphUri: async () => draftGraph, holdReplaceableDraft: async () => () => {} },
    },
    extractionRegistry: new ExtractionPipelineRegistry(), fileStore: new FileStore(join(directory, 'files')),
    extractionStatus: new Map(), assertionImportLocks: new Map(), requestAgentAddress: AUTHOR,
    authentication: requestAuthentication({ kind: 'anonymous', mode: 'disabled' }),
  } as unknown as RequestContext;
  const has = async (quad: Quad) => {
    const result = await store.query(`ASK { GRAPH <${quad.graph}> { <${quad.subject}> <${quad.predicate}> ${quad.object} } }`);
    return result.type === 'boolean' && result.value;
  };
  return { ctx, store, response, has, run: () => handleKaImportFile(ctx, NAME) };
}

describe('real KA import handler scoped replacement', () => {
  it('replaces old root and named contents while retaining other assets metadata', async () => {
    const f = await fixture();
    await f.run();
    expect(f.response.status, f.response.body).toBe(200);
    expect(JSON.parse(f.response.body).extraction.status).toBe('completed');
    for (const quad of prior) expect(await f.has(quad)).toBe(false);
    expect(await f.has(unrelated)).toBe(true);
    expect(await f.store.countQuads(ROOT)).toBeGreaterThan(0);
    expect(await f.store.countQuads(CHILD)).toBe(0);
    expect(f.ctx.assertionImportLocks.size).toBe(0);
  });

  it('removes the old contents when the new file is stored without extraction', async () => {
    const f = await fixture({ filename: 'photo.png', contentType: 'image/png', content: Buffer.from('not read') });
    // The shared and the published version of the same asset, in the graphs of their own layers.
    const versions: Quad[] = [MemoryLayer.SharedWorkingMemory, MemoryLayer.VerifiableMemory].map((layer) => ({
      ...prior[0]!, graph: contextGraphLayerUri(CG, layer, AUTHOR, 1n),
    }));
    await f.store.insert(versions);
    for (const quad of prior) expect(await f.has(quad)).toBe(true);
    await f.run();
    expect(f.response.status, f.response.body).toBe(200);
    expect(JSON.parse(f.response.body).extraction.status).toBe('skipped');
    for (const quad of prior) expect(await f.has(quad), `${quad.graph} ${quad.subject} is still there`).toBe(false);
    for (const quad of [...versions, unrelated]) expect(await f.has(quad), `${quad.graph} is gone`).toBe(true);
  });

  it.each([
    ['numbered', ROOT],
    ['named after the asset', ASSERTION],
  ])('keeps the earlier draft when a file without extraction cannot be recorded and its graph is %s', async (_layout, draftGraph) => {
    const f = await fixture({ filename: 'photo.png', contentType: 'image/png', content: Buffer.from('not read') }, draftGraph);
    const earlier: Quad[] = [
      { ...prior[0]!, graph: draftGraph },
      { ...prior[1]!, graph: assertionScopedGraphUri(draftGraph, 'urn:source:named') },
      prior[2]!,
    ];
    await f.store.insert(earlier);
    const failure = new Error('record insert failed');
    const drop = vi.spyOn(f.store, 'dropGraph');
    vi.spyOn(f.store, 'insert').mockRejectedValueOnce(failure);
    await expect(f.run()).rejects.toBe(failure);
    expect(drop.mock.calls.map(([graph]) => graph)).toEqual(expect.arrayContaining([earlier[0]!.graph, earlier[1]!.graph]));
    for (const quad of [...earlier, unrelated]) expect(await f.has(quad), `${quad.graph} ${quad.subject} is gone`).toBe(true);
    expect(await f.store.countQuads(META)).toBe(2);
    expect(f.ctx.assertionImportLocks.size).toBe(0);
  });

  it('restores all successful drops and metadata when the final insert fails', async () => {
    const f = await fixture();
    const failure = new Error('fresh insert failed');
    vi.spyOn(f.store, 'insert').mockRejectedValueOnce(failure);
    await expect(f.run()).rejects.toBe(failure);
    for (const quad of [...prior, unrelated]) expect(await f.has(quad)).toBe(true);
    expect(f.ctx.assertionImportLocks.size).toBe(0);
  });

  it('restores a dropped child when the later root drop fails', async () => {
    const f = await fixture();
    const drop = f.store.dropGraph.bind(f.store);
    const failure = new Error('root drop failed');
    vi.spyOn(f.store, 'dropGraph').mockImplementation(async graph => {
      if (graph === ROOT) throw failure;
      return drop(graph);
    });
    await expect(f.run()).rejects.toBe(failure);
    for (const quad of [...prior, unrelated]) expect(await f.has(quad)).toBe(true);
  });

  it('retains the original write failure and records a failed data rollback while restoring metadata', async () => {
    const f = await fixture();
    const failure = new Error('fresh insert failed');
    vi.spyOn(f.store, 'insert').mockRejectedValueOnce(failure).mockRejectedValueOnce(new Error('snapshot restore failed'));
    await expect(f.run()).rejects.toBe(failure);
    expect(f.ctx.extractionStatus.get(ASSERTION)?.error).toContain('data rollback failed: snapshot restore failed');
    expect(await f.has(prior[2]!)).toBe(true);
    expect(await f.has(unrelated)).toBe(true);
    expect(f.ctx.assertionImportLocks.size).toBe(0);
  });
});

describe('real KA import handler on a node without a document converter', () => {
  const office = 'application/vnd.openxmlformats-officedocument';
  async function skipped(filename: string, contentType: string) {
    const f = await fixture({ filename, contentType, content: Buffer.from('not read') });
    await f.run();
    expect(f.response.status, f.response.body).toBe(200);
    const { fileHash, detectedContentType, extraction } = JSON.parse(f.response.body);
    expect(await f.ctx.fileStore.get(fileHash)).toEqual(Buffer.from('not read'));
    const { skipReason, ...rest } = extraction;
    expect({ detectedContentType, ...rest }).toEqual({ detectedContentType: contentType, status: 'skipped', tripleCount: 0, pipelineUsed: null });
    return skipReason as string;
  }

  it.each([
    ['report.pdf', 'application/pdf'],
    ['report.docx', `${office}.wordprocessingml.document`],
    ['slides.pptx', `${office}.presentationml.presentation`],
    ['table.xlsx', `${office}.spreadsheetml.sheet`],
  ])('stores %s and says that the converter is missing and how to add it', async (filename, contentType) => {
    const reason = await skipped(filename, contentType);
    expect(reason).toMatch(/^this node has no document converter/);
    expect(reason).toContain('the file was stored but no text was taken from it');
    expect(reason).toMatch(/install markitdown with its pdf, docx, pptx and xlsx extras on the node's PATH, restart the node and import the file again/);
    expect(reason).not.toContain('text/markdown');
  });

  it('says nothing about a converter for a type that no converter reads', async () => {
    const reason = await skipped('data.json', 'application/json');
    expect(reason).toContain('no extraction pipeline registered for content type "application/json"');
    expect(reason).not.toContain('markitdown');
  });
});
