import { describe, expect, it, vi } from 'vitest';
import { keccak256ContentHash } from '../src/imported-artifact-bytes.js';
import { readImportedFileRecords } from '../src/imported-file-records.js';
import { ImportedArtifactMetadataError, resolveImportedArtifactMetadata } from '../src/imported-artifact-metadata.js';

const AGENT = `0x${'aB'.repeat(20)}`;
const OTHER = `0x${'cd'.repeat(20)}`;
const HASH = keccak256ContentHash(Buffer.from('source'));
const CG = `${AGENT}/team`;
const ROOT = `did:dkg:context-graph:${CG}`;
const read = (rows: ReadonlyArray<readonly [string, string]>, hash = HASH, states: readonly string[] = []) => {
  const query = vi.fn(async (sparql: string) => ({ type: 'bindings', bindings: sparql.startsWith('SELECT ?state')
    ? states.map((state) => ({ state: `"${state}"` })) : rows.map(([g, s]) => ({ g, s })) }));
  return { query, result: readImportedFileRecords({ hash, query }) };
};

describe('the import records of a file', () => {
  const imported = [`${ROOT}/_meta`, `${ROOT}/assertion/${AGENT}/report`] as const;

  it('reads the importing agent and graph from the record, also under a sub-graph', async () => {
    const { result } = read([imported, [`${ROOT}/_meta`, `${ROOT}/docs/assertion/${OTHER}/copy`]]);
    expect(await result).toEqual({ sharedAssets: [], records: [
      { contextGraphId: CG, agentAddress: AGENT, assertionUri: imported[1], shared: false },
      { contextGraphId: CG, subGraphName: 'docs', agentAddress: OTHER, assertionUri: `${ROOT}/docs/assertion/${OTHER}/copy`, shared: false },
    ] });
  });

  it.each([
    ['its draft', `_working_memory/${AGENT.toLowerCase()}/7`, false],
    ['its share', `_shared_memory/${AGENT.toLowerCase()}/7`, true],
    ['its published asset', `_verifiable_memory/${AGENT.toLowerCase()}/7`, true],
    ['a share of another agent', `_shared_memory/${OTHER}/7`, false],
    ['a share in a sub-graph', `docs/_shared_memory/${AGENT.toLowerCase()}/7`, false],
    ['the data graph of a sub-graph', 'docs', false],
    ['a snapshot', '_shared_memory_snapshots/_/op/ka', false],
    ['a draft of the earlier layout', `assertion/${AGENT}/report`, false],
  ])('counts an import as shared when %s names the file: %s', async (_what, graph, shared) => {
    const { records } = await read([imported, [`${ROOT}/${graph}`, 'urn:any']]).result;
    expect(records).toMatchObject([{ agentAddress: AGENT, shared }]);
  });

  it.each(['', '/context/42', '/_shared_memory', '/_verifiable_memory/3'])('counts a graph without an author only for an import recorded as shared: %s', async (part) => {
    const rows = [imported, [`${ROOT}${part}`, imported[1]]] as const;
    for (const state of ['promoted', 'published', 'finalized']) expect((await read(rows, HASH, [state]).result).records).toMatchObject([{ shared: true }]);
    for (const states of [[], ['created'], ['discarded'], ['created', 'published']]) {
      const { query, result } = read(rows, HASH, states);
      expect((await result).records).toMatchObject([{ shared: false }]);
      expect(query).toHaveBeenCalledTimes(2);
    }
  });

  it('asks for the recorded state only when a graph without an author names the file', async () => {
    const { query, result } = read([imported, [`${ROOT}/_shared_memory/${OTHER}/7`, 'urn:any']]);
    await result;
    expect(query).toHaveBeenCalledTimes(1);
  });

  it('counts an import as shared when the data graph of its context graph or sub-graph names the file', async () => {
    const inSubGraph = [`${ROOT}/_meta`, `${ROOT}/docs/assertion/${AGENT}/report`] as const;
    for (const [record, graph, shared] of [[imported, ROOT, true], [inSubGraph, `${ROOT}/docs`, true], [inSubGraph, ROOT, false]] as const) {
      expect((await read([record, [graph, 'urn:any']], HASH, ['published']).result).records).toMatchObject([{ shared }]);
    }
  });

  it('takes no record from the content of an asset', async () => {
    const draftCalledMeta = `${ROOT}/assertion/${OTHER}/_meta`;
    expect(await read([
      [`${ROOT}/_working_memory/${OTHER}/3`, imported[1]],
      [draftCalledMeta, `${ROOT}/assertion/${OTHER}/assertion/${OTHER}/report`],
      [`${ROOT}/_meta`, `did:dkg:context-graph:elsewhere/assertion/${OTHER}/report`],
    ]).result).toEqual({ records: [], sharedAssets: [] });
  });

  it('lists the shared and published assets that name the file, not the drafts', async () => {
    expect((await read([
      [`${ROOT}/_working_memory/${OTHER}/3`, 'urn:any'], [`${ROOT}/assertion/${OTHER}/report`, 'urn:any'],
      [`${ROOT}/_shared_memory/${OTHER}/3`, 'urn:any'], [`${ROOT}/docs/_verifiable_memory/${AGENT}/4`, 'urn:any'],
      [`${ROOT}/_shared_memory`, 'urn:any'], ['urn:elsewhere/_shared_memory/a/1', 'urn:any'],
    ]).result).sharedAssets).toEqual([
      { contextGraphPath: CG, agentAddress: OTHER }, { contextGraphPath: `${CG}/docs`, agentAddress: AGENT }, { contextGraphPath: CG },
    ]);
  });

  it('asks the store only for a hash in the recorded form', async () => {
    for (const hash of ['sha256:' + 'a'.repeat(64), 'keccak256:"} DROP', '']) {
      const { query, result } = read([imported], hash);
      expect(await result).toEqual({ records: [], sharedAssets: [] });
      expect(query).not.toHaveBeenCalled();
    }
    const { query, result } = read([], HASH.toUpperCase().replace('KECCAK', 'keccak'));
    await result;
    expect(query.mock.calls[0][0]).toContain(`"${HASH}"`);
  });
});

describe('import metadata for a reader that may not see every record', () => {
  const assertionUri = `${ROOT}/assertion/${AGENT}/report`;
  const older = keccak256ContentHash(Buffer.from('older'));
  const resolve = (accept: boolean | undefined, options: { status?: string; shared?: string; requested?: string } = {}) => resolveImportedArtifactMetadata({
    contextGraphId: CG, assertionUri, allowSharedMemoryFallback: true, requestedFileHash: options.requested,
    ...(accept === undefined ? {} : { acceptDurable: async () => accept }),
    query: async (sparql) => ({ type: 'bindings', bindings: sparql.includes('SELECT ?fileHash')
      ? [{ fileHash: HASH, contentType: 'text/plain', extractionStatus: options.status ?? 'completed', structuralTripleCount: '1' }]
      : sparql.includes('SELECT ?sourceFile') && options.shared ? [{ sourceFile: `urn:dkg:file:${options.shared}`, contentType: 'text/plain' }] : [] }),
  });

  it('gives the record when it is accepted, and checks the requested hash then', async () => {
    expect(await resolve(true)).toMatchObject({ source: 'durable', sourceFileHash: HASH });
    await expect(resolve(true, { requested: older })).rejects.toMatchObject({ code: 'hash_mismatch' });
  });

  it('answers with the shared content, or as if there were no import, when it is not', async () => {
    expect(await resolve(false, { shared: older })).toMatchObject({ source: 'shared-memory', sourceFileHash: older });
    for (const options of [{}, { requested: older }, { status: 'skipped' }]) {
      await expect(resolve(false, options)).rejects.toMatchObject({ code: 'not_found' });
    }
    await expect(resolve(undefined, { status: 'skipped' })).rejects.toBeInstanceOf(ImportedArtifactMetadataError);
    await expect(resolve(undefined, { status: 'skipped' })).rejects.toMatchObject({ code: 'incomplete' });
  });

  it('passes on a store that cannot answer', async () => {
    await expect(resolveImportedArtifactMetadata({ contextGraphId: CG, assertionUri, acceptDurable: async () => true,
      query: async () => { throw new Error('store is away'); } })).rejects.toThrow('store is away');
  });
});
