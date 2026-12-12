// SPDX-License-Identifier: Apache-2.0

import { randomUUID } from 'node:crypto';
import { contextGraphMetaGraphUri, DKG_ONTOLOGY, MemoryLayer } from '@origintrail-official/dkg-core';
import {
  BlazegraphNamespaceManager,
  BlazegraphStore,
  blazegraphNamespaceApiUrlFromSparqlEndpoint,
  type Quad,
} from '@origintrail-official/dkg-storage';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildDurableMetaPlan, readDurableMetaPlanWindow } from '../src/sync/responder/durable-meta-plan.js';
import { readDurableMetaPage } from '../src/sync/responder/graph-plan.js';

const URL = process.env.BLAZEGRAPH_TEST_URL;
const CG = `durable-meta-plan-live-${randomUUID()}`;
const CG_ENTITY = `did:dkg:context-graph:${CG}`;
const GRAPH = contextGraphMetaGraphUri(CG);
const DKG = 'http://dkg.io/ontology/';
const XSD = 'http://www.w3.org/2001/XMLSchema#';
const VM = `"${MemoryLayer.VerifiableMemory}"`;
const WM = `"${MemoryLayer.WorkingMemory}"`;
const DELEGATION_PREFIX = `did:dkg:agent-delegation:${CG}:`;
/** A promoted assertion that the last case sends back to working memory. */
const REOPENED_LIFECYCLE = 'urn:lifecycle:reopened';
const REOPENED_NAMED = `${CG_ENTITY}/assertion/0xabc/reopened`;

function q(subject: string, predicate: string, object: string): Quad {
  return { subject, predicate, object, graph: GRAPH };
}

function descriptor(index: number, status: string): Quad[] {
  const ual = `did:dkg:base:84532/0x${'1'.repeat(40)}/${index}`;
  return [
    q(ual, `${DKG}contentScopeVersion`, `"2"^^<${XSD}integer>`),
    q(ual, `${DKG}status`, `"${status}"`),
    q(ual, `${DKG}kaUal`, ual),
    q(ual, `${DKG}assertionVersion`, `"1"^^<${XSD}integer>`),
    q(ual, `${DKG}merkleRoot`, `"root-${index}"`),
  ];
}

// One subject per admission branch, and one per way of not being admitted.
// Agent-delegation subjects have their own cases below.
const ADMITTED: Quad[] = [
  q(CG_ENTITY, 'http://schema.org/name', '"root"'),
  q(CG_ENTITY, DKG_ONTOLOGY.DKG_ALLOWED_AGENT, '"0xAcTiVe"'),
  q(CG_ENTITY, DKG_ONTOLOGY.DKG_ALLOWED_AGENT, '"0xReVoKeD"'),
  q(CG_ENTITY, DKG_ONTOLOGY.DKG_REVOKED_AGENT, '"0xREVOKED"'),
  q('did:dkg:activity:one', `${DKG}note`, '"activity"'),
  q('urn:lifecycle:vm', `${DKG}memoryLayer`, VM),
  q('urn:lifecycle:vm', `${DKG}assertionGraph`, 'urn:assertion-graph:1'),
  q('urn:lifecycle:vm', `${DKG}assertionName`, '"named"'),
  q('urn:assertion-graph:1', `${DKG}label`, '"assertion graph row"'),
  q('urn:event:generated', 'http://www.w3.org/ns/prov#generated', 'urn:lifecycle:vm'),
  q('urn:event:used', 'http://www.w3.org/ns/prov#used', 'urn:lifecycle:vm'),
  // A record in working memory and in another layer is not a working-memory record.
  q('urn:lifecycle:two-layers', `${DKG}memoryLayer`, WM),
  q('urn:lifecycle:two-layers', `${DKG}memoryLayer`, VM),
  q(`${CG_ENTITY}/assertion/0xabc/named`, `${DKG}label`, '"assertion name row"'),
  q(REOPENED_LIFECYCLE, `${DKG}memoryLayer`, VM),
  q(REOPENED_LIFECYCLE, `${DKG}assertionName`, '"reopened"'),
  q(REOPENED_NAMED, `${DKG}label`, '"named by the reopened assertion"'),
  ...descriptor(1, 'confirmed'),
  ...descriptor(2, 'confirmed'),
  ...descriptor(3, 'confirmed'),
];
const ACTIVE_DELEGATION = `${DELEGATION_PREFIX}0xactive`;
const DELEGATIONS: Quad[] = [
  q(ACTIVE_DELEGATION, DKG_ONTOLOGY.DKG_DELEGATION_AGENT, '"0xactive"'),
  q(`${DELEGATION_PREFIX}0xrevoked`, DKG_ONTOLOGY.DKG_DELEGATION_AGENT, '"0xrevoked"'),
  q(`${DELEGATION_PREFIX}0xorphaned`, DKG_ONTOLOGY.DKG_DELEGATION_AGENT, '"0xorphaned"'),
];
const NOT_ADMITTED: Quad[] = [
  q('did:dkg:join-request:one', `${DKG}memoryLayer`, VM),
  q('urn:lifecycle:wm', `${DKG}memoryLayer`, WM),
  q('urn:lifecycle:wm', `${DKG}assertionGraph`, 'urn:assertion-graph:wm'),
  q('urn:lifecycle:wm', `${DKG}assertionName`, '"working"'),
  q('urn:assertion-graph:wm', `${DKG}label`, '"assertion graph of a working-memory lifecycle"'),
  q('urn:event:working', 'http://www.w3.org/ns/prov#generated', 'urn:lifecycle:wm'),
  q('urn:event:used-working', 'http://www.w3.org/ns/prov#used', 'urn:lifecycle:wm'),
  q(`${CG_ENTITY}/assertion/0xabc/working`, `${DKG}label`, '"named only by a working-memory lifecycle"'),
  q(`${CG_ENTITY}/assertion/0xabc/unnamed`, `${DKG}label`, '"no lifecycle has this name"'),
  q('urn:noise', `${DKG}label`, '"noise"'),
  ...descriptor(4, 'tentative'),
];

const isDelegation = (subject: string): boolean => subject.startsWith(DELEGATION_PREFIX);

describe('durable metadata paged from a session plan (live Blazegraph)', () => {
  let store: BlazegraphStore;
  let manager: BlazegraphNamespaceManager;
  let handles: Awaited<ReturnType<BlazegraphNamespaceManager['acquireMany']>>;

  beforeAll(async () => {
    if (!URL) throw new Error('BLAZEGRAPH_TEST_URL is required for the live Blazegraph suite');
    manager = new BlazegraphNamespaceManager({ namespaceApiUrl: blazegraphNamespaceApiUrlFromSparqlEndpoint(URL) });
    handles = await manager.acquireMany([CG]);
    store = new BlazegraphStore(handles[0]!.sparqlUrl, { timeout: 15_000 });
    await store.insert([...ADMITTED, ...DELEGATIONS, ...NOT_ADMITTED]);
  });

  afterAll(async () => {
    if (store) await store.close();
    if (handles) await manager.disposeAll(handles);
  });

  const buildPlan = () => buildDurableMetaPlan({
    store,
    contextGraphId: CG,
    registeredSubGraphNames: [],
    budgetKey: 'live',
  });

  it('plans exactly the admitted subjects with their row counts', async () => {
    const plan = await buildPlan();
    const expected = new Map<string, number>();
    for (const quad of ADMITTED) expected.set(quad.subject, (expected.get(quad.subject) ?? 0) + 1);
    const planned = plan.subjects.filter((entry) => !isDelegation(entry.subject));
    expect(new Map(planned.map((entry) => [entry.subject, entry.rowCount]))).toEqual(expected);
    expect(plan.blankNodeRows).toBe(0);
    expect(plan.totalRows).toBe(plan.subjects.reduce((rows, entry) => rows + entry.rowCount, 0));
  });

  it('never plans the delegation of a revoked or an unknown agent', async () => {
    const delegations = (await buildPlan()).subjects.map((entry) => entry.subject).filter(isDelegation);
    expect(delegations.filter((subject) => subject !== ACTIVE_DELEGATION)).toEqual([]);
  });

  // The store-side delegation test admits the same subject on this store as on
  // Oxigraph (#3186), and the plan embeds that test.
  it('plans the delegation of an active member (#3186)', async () => {
    const delegations = (await buildPlan()).subjects.map((entry) => entry.subject).filter(isDelegation);
    expect(delegations).toEqual([ACTIVE_DELEGATION]);
  });

  it('serves every admitted row once, in pages of whole subjects', async () => {
    const pages: Array<Array<{ s: string; p: string; o: string }>> = [];
    for (let offset = 0, guard = 0; guard < 50; guard += 1) {
      const rows = await readDurableMetaPage({
        store,
        contextGraphId: CG,
        registeredSubGraphNames: [],
        offset,
        limit: 4,
      });
      if (rows.length === 0) break;
      pages.push(rows.map(({ s, p, o }) => ({ s, p, o })));
      offset += rows.length;
    }
    const served = pages.flat();
    const outsideDelegations = served.filter((row) => !isDelegation(row.s));
    expect(new Set(outsideDelegations.map(({ s, p, o }) => JSON.stringify([s, p, o]))))
      .toEqual(new Set(ADMITTED.map(({ subject, predicate, object }) => JSON.stringify([subject, predicate, object]))));
    expect(outsideDelegations).toHaveLength(ADMITTED.length);
    expect(served.filter((row) => isDelegation(row.s) && row.s !== ACTIVE_DELEGATION)).toEqual([]);
    const pageOfSubject = new Map<string, number>();
    pages.forEach((page, index) => {
      for (const row of page) {
        expect(pageOfSubject.get(row.s) ?? index).toBe(index);
        pageOfSubject.set(row.s, index);
      }
    });
  });

  // Last: it changes the fixture.
  it('stops serving a subject, and the subject it named, once it is no longer admitted', async () => {
    const plan = await buildPlan();
    const windowOf = (subject: string) => {
      const index = plan.subjects.findIndex((entry) => entry.subject === subject);
      expect(index).toBeGreaterThanOrEqual(0);
      return readDurableMetaPlanWindow(store, plan, plan.rowsBefore[index]!, 1);
    };
    expect(await windowOf(REOPENED_LIFECYCLE)).toHaveLength(2);
    expect(await windowOf(REOPENED_NAMED)).toHaveLength(1);

    // The assertion goes back to working memory; no row count changes.
    await store.deleteByPattern({ graph: GRAPH, subject: REOPENED_LIFECYCLE, predicate: `${DKG}memoryLayer` });
    await store.insert([q(REOPENED_LIFECYCLE, `${DKG}memoryLayer`, WM)]);

    await expect(windowOf(REOPENED_LIFECYCLE)).rejects.toThrow(`subject ${REOPENED_LIFECYCLE}: expected 2 rows, found 0`);
    await expect(windowOf(REOPENED_NAMED)).rejects.toThrow(`subject ${REOPENED_NAMED}: expected 1 rows, found 0`);
  });
});

/**
 * The plan and its page reads on a metadata graph of several thousand
 * lifecycle records and some non-IRI subjects, in a namespace that holds a
 * second context graph as well. Every read has to come back inside this
 * store's deadline, a third of the adapter's default.
 */
describe('durable metadata plan at size (live Blazegraph)', () => {
  const SCALE_CG = `durable-meta-plan-scale-${randomUUID()}`;
  const SCALE_ENTITY = `did:dkg:context-graph:${SCALE_CG}`;
  const SCALE_GRAPH = contextGraphMetaGraphUri(SCALE_CG);
  const OTHER_GRAPH = contextGraphMetaGraphUri(`${SCALE_CG}-other`);
  const LIFECYCLES = 3_000;
  const DRAFTS = 3_000;
  const OTHER_DESCRIPTORS = 4_000;
  /** Non-IRI subjects of each kind: beside a memory layer other than working memory, and in working memory. */
  const NON_IRI_SUBJECTS = 40;
  const DEADLINE_MS = 10_000;
  let store: BlazegraphStore;
  let manager: BlazegraphNamespaceManager;
  let handles: Awaited<ReturnType<BlazegraphNamespaceManager['acquireMany']>>;

  beforeAll(async () => {
    if (!URL) throw new Error('BLAZEGRAPH_TEST_URL is required for the live Blazegraph suite');
    manager = new BlazegraphNamespaceManager({ namespaceApiUrl: blazegraphNamespaceApiUrlFromSparqlEndpoint(URL) });
    handles = await manager.acquireMany([SCALE_CG]);
    store = new BlazegraphStore(handles[0]!.sparqlUrl, { timeout: DEADLINE_MS });
    const quads: Quad[] = [];
    for (let index = 0; index < OTHER_DESCRIPTORS; index += 1) {
      quads.push({
        graph: OTHER_GRAPH,
        subject: `did:dkg:base:84532/0x${'2'.repeat(40)}/${index + 1}`,
        predicate: `${DKG}assertionGraph`,
        object: `urn:assertion-graph:other:${index}`,
      });
    }
    for (let index = 0; index < LIFECYCLES; index += 1) {
      const lifecycle = `urn:lifecycle:scale:${index}`;
      quads.push(
        { graph: SCALE_GRAPH, subject: lifecycle, predicate: `${DKG}memoryLayer`, object: VM },
        { graph: SCALE_GRAPH, subject: lifecycle, predicate: `${DKG}assertionName`, object: `"name-${index}"` },
        { graph: SCALE_GRAPH, subject: `${SCALE_ENTITY}/assertion/0xabc/name-${index}`, predicate: `${DKG}label`, object: `"named ${index}"` },
      );
    }
    for (let index = 0; index < DRAFTS; index += 1) {
      quads.push({
        graph: SCALE_GRAPH,
        subject: `${SCALE_ENTITY}/assertion/0xabc/draft-${index}`,
        predicate: `${DKG}label`,
        object: `"draft ${index}"`,
      });
    }
    for (let offset = 0; offset < quads.length; offset += 4_000) await store.insert(quads.slice(offset, offset + 4_000));
    // Metadata from before writers were held to IRI subjects. One insert, so
    // that a label names one node in all of its rows.
    const nonIri: Quad[] = [];
    for (let index = 0; index < NON_IRI_SUBJECTS; index += 1) {
      nonIri.push(
        { graph: SCALE_GRAPH, subject: `_:kept${index}`, predicate: `${DKG}memoryLayer`, object: VM },
        { graph: SCALE_GRAPH, subject: `_:kept${index}`, predicate: `${DKG}label`, object: `"kept ${index}"` },
        { graph: SCALE_GRAPH, subject: `_:working${index}`, predicate: `${DKG}memoryLayer`, object: WM },
        { graph: SCALE_GRAPH, subject: `_:working${index}`, predicate: `${DKG}label`, object: `"working ${index}"` },
      );
    }
    await store.insert(nonIri);
  }, 120_000);

  afterAll(async () => {
    if (store) await store.close();
    if (handles) await manager.disposeAll(handles);
  });

  it('builds the plan and reads every page inside the store deadline', async () => {
    const plan = await buildDurableMetaPlan({
      store,
      contextGraphId: SCALE_CG,
      registeredSubGraphNames: [],
      budgetKey: 'live-scale',
    });
    // The lifecycle records and the subjects they name; no draft. Then the
    // rows of the non-IRI subjects that are not in working memory.
    expect(plan.subjects).toHaveLength(2 * LIFECYCLES);
    expect(plan.subjects.filter((entry) => entry.namedBy !== undefined)).toHaveLength(LIFECYCLES);
    expect(plan.blankNodeRows).toBe(2 * NON_IRI_SUBJECTS);
    expect(plan.totalRows).toBe(3 * LIFECYCLES + 2 * NON_IRI_SUBJECTS);

    const rows: Array<{ s: string; p: string; o: string }> = [];
    for (let offset = 0, guard = 0; offset < plan.totalRows && guard < 100; guard += 1) {
      const window = await readDurableMetaPlanWindow(store, plan, offset, 1_500);
      expect(window.length).toBeGreaterThan(0);
      for (const { s, p, o } of window) rows.push({ s, p, o });
      offset += window.length;
    }
    expect(rows).toHaveLength(3 * LIFECYCLES + 2 * NON_IRI_SUBJECTS);
    expect(new Set(rows.map(({ s, p, o }) => JSON.stringify([s, p, o]))).size).toBe(rows.length);
    expect(rows.some((row) => row.s.includes('/draft-'))).toBe(false);
    // The non-IRI rows are the tail, whole subjects, and none of working memory.
    const tail = rows.slice(3 * LIFECYCLES);
    expect(rows.slice(0, 3 * LIFECYCLES).every((row) => !row.s.startsWith('_:'))).toBe(true);
    expect(tail.every((row) => row.s.startsWith('_:'))).toBe(true);
    expect(new Set(tail.map((row) => row.s)).size).toBe(NON_IRI_SUBJECTS);
    expect(tail.filter((row) => row.p === `${DKG}label`).map((row) => row.o).sort())
      .toEqual(Array.from({ length: NON_IRI_SUBJECTS }, (_, index) => `"kept ${index}"`).sort());
  }, 60_000);
});
