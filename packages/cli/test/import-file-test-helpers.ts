/**
 * Fixtures for the tests of `POST /api/knowledge-assets/:name/wm/import-file`.
 *
 * `runImportFileOrchestration` (`import-file-orchestration.shared.ts`) sends a
 * multipart body through the real route handler, `handleKaImportFile`. The
 * file store, the extraction registry, the multipart parser and the Markdown
 * extractor are the real ones too.
 *
 * The agent is a stand-in: it records what the route writes and can be told to
 * fail at one step of the import. `knowledge-assets-import-replacement.test.ts`
 * runs the same handler on a real store.
 */

import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { existsSync } from 'node:fs';
import {
  ExtractionPipelineRegistry,
  type ExtractionPipeline,
  type ExtractionInput,
  type ConverterOutput,
  MemoryLayer,
  contextGraphAssertionUri,
  contextGraphLayerUri,
  contextGraphMetaUri,
  assertionLifecycleUri,
} from '@origintrail-official/dkg-core';
import { autoPartition, findReservedSubjectPrefix, assertionScopedGraphUri } from '@origintrail-official/dkg-publisher';
import { FileStore } from '../src/file-store.js';
import type { ExtractionStatusRecord } from '../src/extraction-status.js';
import { parseBoundary } from '../src/http/multipart.js';
import { extractFromMarkdown } from '../src/extraction/markdown-extractor.js';

interface CapturedQuad {
  subject: string;
  predicate: string;
  object: string;
  graph: string;
}

interface MockAgent {
  peerId: string;
  resolveSubGraphRegistration: (
    contextGraphId: string,
    subGraphName: string,
  ) => Promise<{ registered: true } | { registered: false; detail: string }>;
  /** The write check every import passes first: here the graph exists and is writable. */
  probeContextGraphWritePreflight: () => Promise<Record<string, unknown>>;
  assertion: {
    create: (
      contextGraphId: string,
      name: string,
      opts?: { subGraphName?: string; agentAddress?: string },
    ) => Promise<string>;
  };
  publisher: {
    assertionCreate: (
      contextGraphId: string,
      name: string,
      agentAddress: string,
      subGraphName?: string,
    ) => Promise<string>;
    /** The graph that holds the asset's draft: see `workingMemoryGraph`. */
    wmGraphUri: (
      contextGraphId: string,
      agentAddress: string,
      name: string,
      subGraphName?: string,
    ) => Promise<string>;
  };
  store: {
    insert: (quads: CapturedQuad[]) => Promise<void>;
    createGraph: (graphUri: string) => Promise<void>;
    hasGraph: (graphUri: string) => Promise<boolean>;
    /**
     * Removes every quad from `insertedQuads` that matches the given
     * partial pattern (subject / predicate / object / graph, any subset).
     * Mirrors the real `TripleStore.deleteByPattern` contract so the
     * mock can exercise the stale-`_meta` cleanup introduced in Bug 5a.
     */
    deleteByPattern: (pattern: Partial<CapturedQuad>) => Promise<number>;
    /**
     * Drops every quad in `insertedQuads` whose `graph` matches the URI,
     * matching the real `TripleStore.dropGraph` contract.
     */
    dropGraph: (graphUri: string) => Promise<void>;
    listGraphsByPrefix: (prefix: string) => Promise<string[]>;
    /**
     * Minimal SPARQL query mock that supports exactly one shape: the
     * `CONSTRUCT { ?s ?p ?o } WHERE { GRAPH <g> { ?s ?p ?o } }` pattern
     * used by the route to snapshot the assertion graph for Bug 11
     * rollback. Parses the target graph URI out of the query string,
     * filters `insertedQuads`, and returns them in the adapter's
     * `ConstructResult` shape.
     */
    query: (sparql: string) => Promise<{ type: 'quads'; quads: CapturedQuad[] } | { type: 'bindings'; bindings: Array<Record<string, string>> } | { type: 'boolean'; value: boolean }>;
  };
  /**
   * Every quad the route handler has inserted through agent.store. The
   * daemon makes a single atomic `store.insert` call per import that
   * contains both the data-graph quads (pinned to the assertion graph
   * URI) and the `_meta` quads (pinned to the CG root `_meta` URI), so
   * tests filter this array by `graph` to assert on each side.
   */
  insertedQuads: CapturedQuad[];
  createdAssertions: Array<{ contextGraphId: string; name: string; agentAddress: string; subGraphName?: string }>;
  /**
   * Graph URIs that have been dropped via `store.dropGraph`.
   */
  droppedGraphs: string[];
  /**
   * Monotonically-incrementing counter of `store.insert` calls. Used
   * by Bug 22 regression tests to prove the rollback path did NOT
   * fire on a deleteByPattern-only failure (insert count unchanged
   * between before and after the failed import).
   */
  readonly insertCallCount: number;
}

interface MockAgentOptions {
  createError?: Error;
  /**
   * When set, every `agent.store.insert` call throws this error. Used by
   * regression tests that simulate a triple-store outage during the
   * atomic multi-graph insert. Bug 11 regression test then verifies
   * that the daemon's rollback path restores the prior-import snapshot.
   */
  insertError?: Error;
  /**
   * Predicate that gates `agent.store.insert` — insert throws when the
   * predicate returns true for the given quads batch. Used by Bug 11's
   * "first insert fails, second (rollback) insert succeeds" regression
   * test, which needs to fail the FIRST call (the fresh data) but let
   * the SECOND call (the snapshot restore) through.
   */
  insertErrorPredicate?: (quads: CapturedQuad[], callNumber: number) => Error | null;
  insertPartialBeforeErrorPredicate?: (quads: CapturedQuad[], callNumber: number) => CapturedQuad[] | null;
  /**
   * When set, `agent.store.deleteByPattern` throws this error.
   * Simulates a failing `_meta` cleanup.
   */
  deleteByPatternError?: Error;
  /**
   * When set, `agent.store.dropGraph` throws this error.
   */
  dropGraphError?: Error;
  /**
   * Predicate form of `dropGraphError`, used when a test needs one graph drop
   * to succeed before a later graph drop fails.
   */
  dropGraphErrorPredicate?: (graphUri: string) => Error | null;
  /**
   * Round 13 Bug 38: predicate that gates `agent.store.query` — when
   * it returns an Error, the query throws. Used by the stage-context
   * preservation tests to simulate a snapshot query failure (the
   * data-graph CONSTRUCT or the scoped `_meta` CONSTRUCT) and verify
   * that the import-file outer catch does NOT overwrite the stage-
   * specific failure message with the raw store error.
   */
  queryErrorPredicate?: (sparql: string) => Error | null;
  registeredSubGraphs?: string[];
  /**
   * An asset without a reserved number keeps its draft in the graph named after
   * it, where `skipped` imports look for earlier contents. Default: numbered.
   */
  draftsByName?: boolean;
}

const knowledgeAssetNumbers = new Map<string, number>();

/** The graph of a numbered draft, as the publisher names it. One number per asset, for all agents of a test file. */
function workingMemoryGraph(
  agent: { peerId: string },
  contextGraphId: string,
  name: string,
  subGraphName?: string,
): string {
  const asset = contextGraphAssertionUri(contextGraphId, agent.peerId, name, subGraphName);
  if (!knowledgeAssetNumbers.has(asset)) knowledgeAssetNumbers.set(asset, knowledgeAssetNumbers.size + 1);
  return contextGraphLayerUri(contextGraphId, MemoryLayer.WorkingMemory, agent.peerId, knowledgeAssetNumbers.get(asset)!, subGraphName);
}

function makeMockAgent(peerId = '0xMockAgentPeerId', options: MockAgentOptions = {}): MockAgent {
  const createdAssertions: Array<{ contextGraphId: string; name: string; agentAddress: string; subGraphName?: string }> = [];
  const insertedQuads: CapturedQuad[] = [];
  const createdGraphs = new Set<string>();
  const droppedGraphs: string[] = [];
  let insertCallCount = 0;
  const agent: MockAgent = {
    peerId,
    createdAssertions,
    insertedQuads,
    droppedGraphs,
    get insertCallCount() { return insertCallCount; },
    async resolveSubGraphRegistration(_contextGraphId: string, subGraphName: string) {
      return options.registeredSubGraphs?.includes(subGraphName)
        ? { registered: true as const }
        : { registered: false as const, detail: 'no connected peer holds it' };
    },
    async probeContextGraphWritePreflight() {
      return {
        storeAvailable: true, exists: true, hasLocalContent: true,
        declarationFound: true, accessPolicy: 'public', callerAuthorized: true,
      };
    },
    assertion: {
      async create(contextGraphId, name, opts): Promise<string> {
        return agent.publisher.assertionCreate(contextGraphId, name, opts?.agentAddress ?? peerId, opts?.subGraphName);
      },
    },
    publisher: {
      async assertionCreate(
        contextGraphId: string,
        name: string,
        agentAddress: string,
        subGraphName?: string,
      ): Promise<string> {
        if (options.createError) throw options.createError;
        createdAssertions.push({ contextGraphId, name, agentAddress, subGraphName });
        return agent.publisher.wmGraphUri(contextGraphId, agentAddress, name, subGraphName);
      },
      async wmGraphUri(contextGraphId, agentAddress, name, subGraphName): Promise<string> {
        return options.draftsByName
          ? contextGraphAssertionUri(contextGraphId, agentAddress, name, subGraphName)
          : workingMemoryGraph({ peerId: agentAddress }, contextGraphId, name, subGraphName);
      },
    },
    store: {
      async insert(quads: CapturedQuad[]): Promise<void> {
        insertCallCount++;
        if (options.insertError) throw options.insertError;
        if (options.insertPartialBeforeErrorPredicate) {
          const partialQuads = options.insertPartialBeforeErrorPredicate(quads, insertCallCount);
          if (partialQuads?.length) insertedQuads.push(...partialQuads);
        }
        if (options.insertErrorPredicate) {
          const err = options.insertErrorPredicate(quads, insertCallCount);
          if (err) throw err;
        }
        insertedQuads.push(...quads);
      },
      async createGraph(graphUri: string): Promise<void> {
        createdGraphs.add(graphUri);
      },
      async hasGraph(graphUri: string): Promise<boolean> {
        return createdGraphs.has(graphUri) || insertedQuads.some(q => q.graph === graphUri);
      },
      async deleteByPattern(pattern: Partial<CapturedQuad>): Promise<number> {
        if (options.deleteByPatternError) throw options.deleteByPatternError;
        const matches = (q: CapturedQuad) =>
          (pattern.subject === undefined || q.subject === pattern.subject)
          && (pattern.predicate === undefined || q.predicate === pattern.predicate)
          && (pattern.object === undefined || q.object === pattern.object)
          && (pattern.graph === undefined || q.graph === pattern.graph);
        let removed = 0;
        for (let i = insertedQuads.length - 1; i >= 0; i--) {
          if (matches(insertedQuads[i]!)) {
            insertedQuads.splice(i, 1);
            removed++;
          }
        }
        return removed;
      },
      async dropGraph(graphUri: string): Promise<void> {
        if (options.dropGraphError) throw options.dropGraphError;
        const predicateError = options.dropGraphErrorPredicate?.(graphUri);
        if (predicateError) throw predicateError;
        createdGraphs.delete(graphUri);
        droppedGraphs.push(graphUri);
        for (let i = insertedQuads.length - 1; i >= 0; i--) {
          if (insertedQuads[i]!.graph === graphUri) {
            insertedQuads.splice(i, 1);
          }
        }
      },
      async listGraphsByPrefix(prefix: string): Promise<string[]> {
        return Array.from(new Set(insertedQuads.map(q => q.graph).filter(graph => graph.startsWith(prefix)))).sort();
      },
      async query(sparql: string): Promise<{ type: 'quads'; quads: CapturedQuad[] } | { type: 'bindings'; bindings: Array<Record<string, string>> } | { type: 'boolean'; value: boolean }> {
        // Round 13 Bug 38: failure injection for stage-context tests.
        if (options.queryErrorPredicate) {
          const err = options.queryErrorPredicate(sparql);
          if (err) throw err;
        }
        // Minimal SPARQL parser supporting the two CONSTRUCT shapes
        // the route uses for Bugs 11 + 15 snapshots:
        //
        //   (a) full data graph:
        //       `CONSTRUCT { ?s ?p ?o } WHERE { GRAPH <g> { ?s ?p ?o } }`
        //   (b) scoped `_meta` rows:
        //       `CONSTRUCT { <subj> ?p ?o } WHERE { GRAPH <g> { <subj> ?p ?o } }`
        //
        // The scoped form is detected by the presence of a
        // `<subject-iri>` token in the WHERE clause's triple pattern
        // instead of the `?s` variable. When detected, results are
        // filtered on both `graph` and `subject`.
        if (/^\s*SELECT\s+DISTINCT\s+\?s/i.test(sparql)) {
          const graphMatch = /GRAPH\s+<([^>]+)>/.exec(sparql);
          if (!graphMatch) {
            return { type: 'bindings', bindings: [] };
          }
          const targetGraph = graphMatch[1]!;
          const literals = Array.from(sparql.matchAll(/"((?:[^"\\]|\\.)*)"/g))
            .map(match => JSON.parse(`"${match[1]}"`) as string);
          const exactSubjects = literals.filter(value => !value.endsWith('/'));
          const subjectPrefixes = literals.filter(value => value.endsWith('/'));
          const subjects = new Set(
            insertedQuads
              .filter(q =>
                q.graph === targetGraph
                && (
                  exactSubjects.includes(q.subject)
                  || subjectPrefixes.some(prefix => q.subject.startsWith(prefix))
                )
              )
              .map(q => q.subject),
          );
          return {
            type: 'bindings',
            bindings: Array.from(subjects).map(s => ({ s })),
          };
        }
        if (!/^\s*CONSTRUCT/i.test(sparql)) {
          return { type: 'bindings', bindings: [] };
        }
        const graphMatch = /GRAPH\s+<([^>]+)>/.exec(sparql);
        if (!graphMatch) {
          return { type: 'bindings', bindings: [] };
        }
        const targetGraph = graphMatch[1]!;
        // Look for a bound-subject pattern of the form
        // `GRAPH <g> { <subj> ?p ?o }`. If we find it, filter by subject.
        const scopedMatch = /GRAPH\s+<[^>]+>\s*\{\s*<([^>]+)>\s+\?p\s+\?o\s*\}/.exec(sparql);
        const quads = insertedQuads
          .filter(q => {
            if (q.graph !== targetGraph) return false;
            if (scopedMatch && q.subject !== scopedMatch[1]) return false;
            return true;
          })
          // Strip the graph URI to mimic the adapter contract where
          // CONSTRUCT results come back with graph="" (see oxigraph/
          // blazegraph CONSTRUCT handling). The daemon re-stamps
          // the target graph on the rollback path.
          .map(q => ({ ...q, graph: '' }));
        return { type: 'quads', quads };
      },
    },
  };
  return agent;
}

/**
 * Return just the data-graph quads from a mock agent's captured inserts,
 * i.e. quads in the asset's working-memory graph.
 */
function getDataGraphQuads(
  agent: MockAgent,
  contextGraphId: string,
  assertionName: string,
  subGraphName?: string,
): Array<{ subject: string; predicate: string; object: string }> {
  const draftGraph = workingMemoryGraph(agent, contextGraphId, assertionName, subGraphName);
  return agent.insertedQuads
    .filter(q => q.graph === draftGraph)
    .map(({ subject, predicate, object }) => ({ subject, predicate, object }));
}

// ── What the route answers ──

interface ImportFileResult {
  assertionUri: string;
  fileHash: string;
  rootEntity?: string;
  detectedContentType: string;
  extraction: {
    status: 'completed' | 'skipped' | 'failed';
    tripleCount: number;
    pipelineUsed: string | null;
    mdIntermediateHash?: string;
    error?: string;
    skipReason?: string;
  };
}

/** Any answer but 200, with its body: a failed extraction, or a refusal `{ error, code? }`. */
class ImportFileRouteError extends Error {
  constructor(
    readonly statusCode: number,
    readonly body: ImportFileResult & { error?: string; code?: string },
  ) {
    super(body.extraction?.error ?? body.error ?? `Import-file request failed with status ${statusCode}`);
  }
}

// ── Multipart body builder for tests ──

const BOUNDARY = '----dkgimporttest';
const CRLF = '\r\n';

function buildMultipart(parts: Array<
  | { kind: 'text'; name: string; value: string }
  | { kind: 'file'; name: string; filename: string; contentType: string; content: Buffer }
>): Buffer {
  const segments: Buffer[] = [];
  for (const p of parts) {
    segments.push(Buffer.from(`--${BOUNDARY}${CRLF}`));
    if (p.kind === 'text') {
      segments.push(Buffer.from(`Content-Disposition: form-data; name="${p.name}"${CRLF}${CRLF}${p.value}`));
    } else {
      segments.push(Buffer.from(
        `Content-Disposition: form-data; name="${p.name}"; filename="${p.filename}"${CRLF}` +
        `Content-Type: ${p.contentType}${CRLF}${CRLF}`,
      ));
      segments.push(p.content);
    }
    segments.push(Buffer.from(CRLF));
  }
  segments.push(Buffer.from(`--${BOUNDARY}--${CRLF}`));
  return Buffer.concat(segments);
}

export { vi, describe, it, expect, beforeEach, afterEach, mkdtemp, rm, readFile, tmpdir, join, existsSync };
export { ExtractionPipelineRegistry, contextGraphAssertionUri, contextGraphMetaUri, assertionLifecycleUri, autoPartition, findReservedSubjectPrefix, assertionScopedGraphUri, FileStore, parseBoundary, extractFromMarkdown };
export { makeMockAgent, workingMemoryGraph, getDataGraphQuads, ImportFileRouteError, BOUNDARY, CRLF, buildMultipart };
export type { ExtractionPipeline, ExtractionInput, ConverterOutput, ExtractionStatusRecord, CapturedQuad, MockAgent, MockAgentOptions, ImportFileResult };
