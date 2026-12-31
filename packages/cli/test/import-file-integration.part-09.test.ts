import { describe, it, expect, beforeEach, afterEach, mkdtemp, rm, readFile, tmpdir, join, existsSync, ExtractionPipelineRegistry, autoPartition, findReservedSubjectPrefix, FileStore, parseBoundary, extractFromMarkdown, contextGraphMetaUri, assertionLifecycleUri, assertionScopedGraphUri, ImportFileRouteError, makeMockAgent, workingMemoryGraph, getDataGraphQuads, BOUNDARY, CRLF, buildMultipart, type ExtractionPipeline, type ExtractionInput, type ConverterOutput, type ExtractionStatusRecord, type CapturedQuad, type MockAgent } from './import-file-test-helpers';
import { runImportFileOrchestration } from './import-file-orchestration.shared';

describe('import-file route — source-file linkage (§10.1 / §6.3 / §10.2)', () => {

    let tmpDir: string;

    let fileStore: FileStore;

    let registry: ExtractionPipelineRegistry;

    let status: Map<string, ExtractionStatusRecord>;

    let agent: MockAgent;


    const RDF_TYPE = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type';

    const DKG = 'http://dkg.io/ontology/';

    const DKG_MARKDOWN_FORM = `${DKG}markdownForm`;

    const XSD_INTEGER = 'http://www.w3.org/2001/XMLSchema#integer';


    beforeEach(async () => {
      tmpDir = await mkdtemp(join(tmpdir(), 'dkg-importfile-test-'));
      fileStore = new FileStore(join(tmpDir, 'files'));
      registry = new ExtractionPipelineRegistry();
      status = new Map();
      agent = makeMockAgent();
    });


    afterEach(async () => {
      await rm(tmpDir, { recursive: true, force: true });
    });


    it('Bug 22: dropGraph failure restores the metaSnapshot that deleteByPattern just cleared', async () => {
      // Round 7 Bug 22 — the narrow window where `deleteByPattern`
      // succeeds but `dropGraph` fails used to leave the old `_meta`
      // rows gone with the data graph still intact (self-inconsistent
      // state, no rollback fires). Bug 22 extends the rollback path
      // to cover this case: on dropGraph failure, metaSnapshot is
      // re-inserted.
      //
      // Prime V1, then fail V2's dropGraph and assert V1's `_meta`
      // rows are byte-perfect restored from the snapshot.
      const bodyV1 = buildMultipart([
        { kind: 'text', name: 'contextGraphId', value: 'cg' },
        { kind: 'file', name: 'file', filename: 'v1.md', contentType: 'text/markdown', content: Buffer.from('# V1\n\nReliable.\n', 'utf-8') },
      ]);
      const resultV1 = await runImportFileOrchestration({
        agent, fileStore, extractionRegistry: registry, extractionStatus: status,
        multipartBody: bodyV1, boundary: BOUNDARY, assertionName: 'bug22-target',
      });
      const assertionUri = resultV1.assertionUri;
      const metaGraphUri = contextGraphMetaUri('cg');

      // Snapshot V1's `_meta` rows keyed by this assertion before the
      // failing V2 attempt.
      const v1Meta = agent.insertedQuads.filter(q =>
        q.graph === metaGraphUri && q.subject === assertionUri,
      );
      expect(v1Meta.length).toBeGreaterThanOrEqual(6);
      const v1SourceFileHash = v1Meta.find(q => q.predicate === `${DKG}sourceFileHash`)?.object;
      expect(v1SourceFileHash).toBe(`"${resultV1.fileHash}"`);

      // Prime a fresh agent with V1's state, inject a dropGraph
      // failure. V2 attempt: deleteByPattern(_meta) succeeds (removes
      // V1's meta rows), dropGraph throws → Bug 22 path restores
      // metaSnapshot.
      const failAgent = makeMockAgent('0xMockAgentPeerId', {
        dropGraphError: new Error('simulated dropGraph outage'),
      });
      for (const q of agent.insertedQuads) {
        failAgent.insertedQuads.push({ ...q });
      }

      const bodyV2 = buildMultipart([
        { kind: 'text', name: 'contextGraphId', value: 'cg' },
        { kind: 'file', name: 'file', filename: 'v2.md', contentType: 'text/markdown', content: Buffer.from('# V2\n\nWill fail.\n', 'utf-8') },
      ]);
      await expect(runImportFileOrchestration({
        agent: failAgent, fileStore, extractionRegistry: registry, extractionStatus: status,
        multipartBody: bodyV2, boundary: BOUNDARY, assertionName: 'bug22-target',
      })).rejects.toThrow('simulated dropGraph outage');

      // V1's `_meta` rows were cleared by deleteByPattern then
      // restored by the Bug 22 rollback. The same keccak256 hash
      // literal that row 16 carried for V1 must still be present.
      const metaAfter = failAgent.insertedQuads.filter(q =>
        q.graph === metaGraphUri && q.subject === assertionUri,
      );
      const restoredSourceFileHash = metaAfter.find(q => q.predicate === `${DKG}sourceFileHash`)?.object;
      expect(restoredSourceFileHash).toBe(v1SourceFileHash);
      expect(metaAfter.length).toBeGreaterThanOrEqual(v1Meta.length);

      // V1's data graph is untouched (dropGraph threw BEFORE doing
      // anything, so no rollback is needed on the data side).
      const assertionGraph = workingMemoryGraph(failAgent, 'cg', 'bug22-target');
      const dataAfter = failAgent.insertedQuads.filter(q => q.graph === assertionGraph);
      expect(dataAfter.length).toBeGreaterThan(0);
    });


    it('Bug 22: deleteByPattern failure triggers NO rollback (nothing was corrupted)', async () => {
      // Inverse guard. If deleteByPattern fails before doing anything,
      // metaCleanupSucceeded stays false and the rollback path must
      // NOT fire — otherwise we'd be inserting stale snapshots into a
      // store that never changed.
      const bodyV1 = buildMultipart([
        { kind: 'text', name: 'contextGraphId', value: 'cg' },
        { kind: 'file', name: 'file', filename: 'v1.md', contentType: 'text/markdown', content: Buffer.from('# V1\n', 'utf-8') },
      ]);
      await runImportFileOrchestration({
        agent, fileStore, extractionRegistry: registry, extractionStatus: status,
        multipartBody: bodyV1, boundary: BOUNDARY, assertionName: 'bug22-nothing',
      });

      const failAgent = makeMockAgent('0xMockAgentPeerId', {
        deleteByPatternError: new Error('simulated delete outage'),
      });
      for (const q of agent.insertedQuads) {
        failAgent.insertedQuads.push({ ...q });
      }
      // Count insertion calls so we can prove the rollback did NOT
      // fire. After the priming, the next insert should be the one
      // that the failing import tries and never reaches.
      const insertCountBefore = failAgent.insertCallCount;

      const bodyV2 = buildMultipart([
        { kind: 'text', name: 'contextGraphId', value: 'cg' },
        { kind: 'file', name: 'file', filename: 'v2.md', contentType: 'text/markdown', content: Buffer.from('# V2\n', 'utf-8') },
      ]);
      await expect(runImportFileOrchestration({
        agent: failAgent, fileStore, extractionRegistry: registry, extractionStatus: status,
        multipartBody: bodyV2, boundary: BOUNDARY, assertionName: 'bug22-nothing',
      })).rejects.toThrow('simulated delete outage');

      // No new insert calls — neither the V2 commit nor any rollback
      // re-insert fired. The state is unchanged so no rollback was
      // needed.
      expect(failAgent.insertCallCount).toBe(insertCountBefore);
    });

    it('Bug 22b: partial graph-family drop failure restores already-dropped child graphs', async () => {
      const bodyV1 = buildMultipart([
        { kind: 'text', name: 'contextGraphId', value: 'cg' },
        { kind: 'file', name: 'file', filename: 'v1.md', contentType: 'text/markdown', content: Buffer.from('# V1\n\nHas child graph.\n', 'utf-8') },
      ]);
      await runImportFileOrchestration({
        agent, fileStore, extractionRegistry: registry, extractionStatus: status,
        multipartBody: bodyV1, boundary: BOUNDARY, assertionName: 'bug22b-target',
      });

      const assertionGraph = workingMemoryGraph(agent, 'cg', 'bug22b-target');
      const childGraph = assertionScopedGraphUri(assertionGraph, 'urn:test:graph:named-rollback');
      const childQuad: CapturedQuad = {
        subject: 'urn:test:entity:child',
        predicate: 'http://schema.org/name',
        object: '"Child Graph"',
        graph: childGraph,
      };
      agent.insertedQuads.push(childQuad);

      const failAgent = makeMockAgent('0xMockAgentPeerId', {
        dropGraphErrorPredicate: (graphUri) =>
          graphUri === assertionGraph ? new Error('simulated root graph drop outage') : null,
      });
      for (const q of agent.insertedQuads) {
        failAgent.insertedQuads.push({ ...q });
      }

      const bodyV2 = buildMultipart([
        { kind: 'text', name: 'contextGraphId', value: 'cg' },
        { kind: 'file', name: 'file', filename: 'v2.md', contentType: 'text/markdown', content: Buffer.from('# V2\n\nWill fail after child drop.\n', 'utf-8') },
      ]);
      await expect(runImportFileOrchestration({
        agent: failAgent, fileStore, extractionRegistry: registry, extractionStatus: status,
        multipartBody: bodyV2, boundary: BOUNDARY, assertionName: 'bug22b-target',
      })).rejects.toThrow('simulated root graph drop outage');

      expect(failAgent.droppedGraphs).toContain(childGraph);
      expect(failAgent.droppedGraphs).not.toContain(assertionGraph);
      expect(failAgent.insertedQuads).toEqual(expect.arrayContaining([
        expect.objectContaining(childQuad),
      ]));
    });
});
