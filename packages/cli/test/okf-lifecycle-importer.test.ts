import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runOkfLifecycleImport, type OkfLifecycleClient, type OkfLifecycleImportOptions } from '../src/okf-lifecycle-importer.js';

const homes: string[] = [];
afterEach(async () => { await Promise.all(homes.splice(0).map(home => rm(home, { recursive: true, force: true }))); });

async function fixture(stage?: string) {
  const home = await mkdtemp(join(tmpdir(), 'okf-owner-')); homes.push(home);
  const calls: string[] = [];
  const client: OkfLifecycleClient = {
    createKnowledgeAsset: vi.fn(async () => { calls.push('create'); return {}; }),
    knowledgeAssetWrite: vi.fn(async (_cg, _name, quads) => { calls.push(`write:${quads.length}`); return { written: quads.length }; }),
    knowledgeAssetDiscard: vi.fn(async () => { calls.push('discard'); return { discarded: true }; }),
    knowledgeAssetFinalize: vi.fn(async () => { calls.push('finalize'); return { merkleRoot: 'root', eip712Digest: 'digest' }; }),
    knowledgeAssetShare: vi.fn(async () => { calls.push('share'); return { swmShared: true, promotedCount: 1 }; }),
  };
  const options: OkfLifecycleImportOptions = {
    client, manifestPath: join(home, 'manifest.json'), contextGraphId: 'cg', subGraphName: 'scope', graph: 'urn:cg',
    replace: false, share: true, notice: vi.fn(), progress: vi.fn(),
    concepts: [{ conceptId: 'folder/asset', iri: 'urn:asset', quads: [{ subject: 'urn:s', predicate: 'urn:p', object: '"value"' }],
      resolvedLinks: [], brokenLinks: [], codeSpanLinks: [], citations: [] }],
  };
  if (stage) await writeFile(options.manifestPath, JSON.stringify({ contextGraphId: 'cg', subGraphName: 'scope', stages: { 'folder/asset': stage } }));
  return { options, client, calls, manifest: async () => JSON.parse(await readFile(options.manifestPath, 'utf8')) };
}

describe('OKF lifecycle importer checkpoints', () => {
  it.each([
    [undefined, ['create', 'write:1', 'finalize', 'share']],
    ['draft', ['discard', 'create', 'write:1', 'finalize', 'share']],
    ['written', ['finalize', 'share']], ['wm', ['finalize', 'share']],
    ['finalized', ['share']], ['swm', []],
  ] as const)('resumes %s in lifecycle order', async (stage, expected) => {
    const f = await fixture(stage);
    await runOkfLifecycleImport(f.options);
    expect(f.calls).toEqual(expected);
    expect((await f.manifest()).stages['folder/asset']).toBe('swm');
  });

  it.each(['createKnowledgeAsset', 'knowledgeAssetWrite', 'knowledgeAssetFinalize', 'knowledgeAssetShare'] as const)(
    'does not checkpoint a failed %s and resumes from the last completed phase', async method => {
      const f = await fixture();
      vi.mocked(f.client[method]).mockRejectedValueOnce(new Error('interrupted'));
      await expect(runOkfLifecycleImport(f.options)).rejects.toThrow('interrupted');
      f.calls.length = 0;
      await runOkfLifecycleImport(f.options);
      const expected = {
        createKnowledgeAsset: ['create', 'write:1', 'finalize', 'share'],
        knowledgeAssetWrite: ['discard', 'create', 'write:1', 'finalize', 'share'],
        knowledgeAssetFinalize: ['finalize', 'share'], knowledgeAssetShare: ['share'],
      };
      expect(f.calls).toEqual(expected[method]);
      expect((await f.manifest()).stages['folder/asset']).toBe('swm');
    },
  );

  it('splits 413 writes without reordering quads or changing the target', async () => {
    const f = await fixture();
    const quads = Array.from({ length: 7 }, (_, i) => ({ subject: 'urn:s', predicate: `urn:p${i}`, object: '"v"' }));
    f.options.concepts[0]!.quads = quads;
    const written: typeof quads = [];
    vi.mocked(f.client.knowledgeAssetWrite).mockImplementation(async (cg, name, batch, options) => {
      expect([cg, name, options]).toEqual(['cg', 'folder_2fasset', { subGraphName: 'scope' }]);
      if (batch.length > 2) throw Object.assign(new Error('too large'), { httpStatus: 413 });
      written.push(...batch); return { written: batch.length };
    });
    expect((await runOkfLifecycleImport(f.options)).written).toBe(7);
    expect(written).toEqual(quads.map(q => ({ ...q, graph: 'urn:cg' })));
    expect(f.calls).toEqual(['create', 'finalize', 'share']);
  });

  it('stops at WM and rejects a share response without completion', async () => {
    const f = await fixture(); f.options.share = false;
    expect((await runOkfLifecycleImport(f.options)).layer).toBe('WM');
    expect(f.calls).toEqual(['create', 'write:1']);
    f.options.share = true;
    vi.mocked(f.client.knowledgeAssetShare).mockResolvedValueOnce({ swmShared: false, promotedCount: 0 });
    await expect(runOkfLifecycleImport(f.options)).rejects.toThrow('swmShared:true');
    expect((await f.manifest()).stages['folder/asset']).toBe('finalized');
  });
});
