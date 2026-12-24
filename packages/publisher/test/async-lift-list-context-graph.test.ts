// SPDX-License-Identifier: Apache-2.0
import { afterEach, describe, expect, it, vi } from 'vitest';
import { OxigraphStore } from '@origintrail-official/dkg-storage';
import {
  CONTROL_CONTEXT_GRAPH_ID,
  CONTROL_HAS_REQUEST,
  CONTROL_PAYLOAD,
  CONTROL_STATUS,
  iri,
  jobSubject,
  literal,
  requestSubject,
} from '../src/async-lift-control-plane.js';
import { TripleStoreAsyncLiftPublisher } from '../src/async-lift-publisher-impl.js';
import { publisherJobReadScope, readPublisherJournalWithScope } from '../src/async-lift-publisher-utils.js';
import { GRAPH, STATUSES, createJobTemplates, jobQuads, seedJobs, type JobSpec } from './_helpers/lift-job-inventory.js';
import { createMixedPublisherInventory } from './_helpers/publisher-inventory.js';

afterEach(() => vi.restoreAllMocks());

describe('canonical publisher graph inventory', () => {
  it('composes graph and status filters while retaining ordering and unscoped raw jobs', async () => {
    const { store, publisher } = await createMixedPublisherInventory('target');
    const ids = (jobs: Awaited<ReturnType<typeof publisher.list>>) => jobs.map(job => job.jobId);
    try {
      expect(publisherJobReadScope(await publisher.getStatus('own-a'))).toEqual({ kind: 'context-graph', contextGraphId: 'target' });
      expect(publisherJobReadScope(await publisher.getStatus('legacy'))).toEqual({ kind: 'operator-only' });
      expect(publisherJobReadScope(await publisher.getStatus('missing'))).toEqual({ kind: 'missing' });
      expect(await readPublisherJournalWithScope(publisher, 'own-a')).toMatchObject({
        scope: { kind: 'context-graph', contextGraphId: 'target' }, journal: { entries: [], maxSeq: -1 },
      });
      expect(await readPublisherJournalWithScope(publisher, 'legacy')).toMatchObject({ scope: { kind: 'operator-only' } });
      expect(await readPublisherJournalWithScope(publisher, 'missing')).toMatchObject({ scope: { kind: 'missing' } });
      expect(ids(await publisher.list())).toEqual(['own-claimed', 'legacy', 'other', 'own-a', 'own-z']);
      expect(ids(await publisher.list({ contextGraphId: 'target' }))).toEqual(['own-claimed', 'own-a', 'own-z']);
      expect(ids(await publisher.list({ contextGraphId: 'target', status: 'accepted' }))).toEqual(['own-a', 'own-z']);
      expect(ids(await publisher.list({ contextGraphId: 'target', status: 'claimed' }))).toEqual(['own-claimed']);
      expect(ids(await publisher.list({ status: 'accepted' }))).toEqual(['legacy', 'other', 'own-a', 'own-z']);
      expect(ids(await publisher.list({ contextGraphId: 'missing' }))).toEqual([]);
    } finally { await store.close(); }
  });

  it('neither fetches nor decodes the jobs of other graphs', async () => {
    const { store, publisher } = await createMixedPublisherInventory('target');
    try {
      const query = vi.spyOn(store, 'query');
      const parse = vi.spyOn(JSON, 'parse');
      const read = async (filter: Parameters<typeof publisher.list>[0]) => {
        query.mockClear();
        parse.mockClear();
        const jobs = await publisher.list(filter);
        const results = await Promise.all(query.mock.results.map((result) => result.value));
        return {
          jobs: jobs.length,
          fetched: results.flatMap((result) => result.type === 'bindings' ? result.bindings : []).length,
          decodedOther: parse.mock.calls.some(([text]) => String(text).includes('another-private-cg')),
        };
      };
      // Control: the complete listing does fetch and decode the other graph's job, so the probe can see one.
      expect(await read({})).toEqual({ jobs: 5, fetched: 5, decodedOther: true });
      expect(await read({ contextGraphId: 'target' })).toEqual({ jobs: 3, fetched: 3, decodedOther: false });
      expect(await read({ contextGraphId: 'target', status: 'accepted' })).toEqual({ jobs: 2, fetched: 2, decodedOther: false });
      expect(await read({ contextGraphId: 'missing' })).toEqual({ jobs: 0, fetched: 0, decodedOther: false });
    } finally { await store.close(); }
  });

  it('answers for incomplete, old and unreadable rows what the payload says, in the order of the complete listing', async () => {
    const store = new OxigraphStore();
    try {
      const quoted = 'cg"} } # \\ \n<x>';
      const spec = (id: string, kind: JobSpec['kind'], acceptedAt: number, contextGraphId = 'target'): JobSpec =>
        ({ id, kind, state: 'accepted', contextGraphId, acceptedAt });
      await seedJobs(store, await createJobTemplates(), [
        spec('z-indexed', 'vm', 3), spec('unindexed', 'vm-unindexed', 1), spec('a-no-graph', 'vm', 3), spec('no-request', 'vm', 2),
        spec('no-graph-other', 'vm', 2, 'other'), spec('other', 'vm', 1, 'other'), spec('quoted', 'vm', 4, quoted),
        spec('raw', 'raw', 1), spec('raw-v0', 'raw-v0', 1), spec('raw-no-graph', 'raw', 1), spec('unreadable', 'vm', 1),
      ]);
      for (const id of ['a-no-graph', 'no-graph-other', 'raw-no-graph']) {
        await store.deleteByPattern({ subject: requestSubject(id), predicate: CONTROL_CONTEXT_GRAPH_ID, graph: GRAPH });
      }
      await store.deleteByPattern({ subject: jobSubject('no-request'), predicate: CONTROL_HAS_REQUEST, graph: GRAPH });
      await store.deleteByPattern({ subject: jobSubject('unreadable'), predicate: CONTROL_PAYLOAD, graph: GRAPH });
      await store.insert([
        { subject: jobSubject('unreadable'), predicate: CONTROL_PAYLOAD, object: literal('{not-json'), graph: GRAPH },
        // A bare row with nothing but a status and a payload.
        { subject: jobSubject('bare'), predicate: CONTROL_STATUS, object: literal('accepted'), graph: GRAPH },
        { subject: jobSubject('bare'), predicate: CONTROL_PAYLOAD, object: literal('{}'), graph: GRAPH },
      ]);
      const publisher = new TripleStoreAsyncLiftPublisher(store);
      const ids = async (contextGraphId: string) => (await publisher.list({ contextGraphId })).map((job) => job.jobId);
      expect(await ids('target')).toEqual(['unindexed', 'no-request', 'a-no-graph', 'z-indexed']);
      expect(await ids('other')).toEqual(['other', 'no-graph-other']);
      expect(await ids(quoted)).toEqual(['quoted']);
      // The same jobs, whole, as the complete listing narrowed by the scope rule.
      for (const status of STATUSES) {
        const all = await publisher.list({ status });
        for (const contextGraphId of ['target', 'other', quoted, 'none']) {
          expect(await publisher.list({ status, contextGraphId })).toEqual(all.filter((job) => {
            const scope = publisherJobReadScope(job);
            return scope.kind === 'context-graph' && scope.contextGraphId === contextGraphId;
          }));
        }
      }
    } finally { await store.close(); }
  });

  it('lists a job once per stored status and payload, however many request links lead to its graph', async () => {
    const store = new OxigraphStore();
    try {
      const templates = await createJobTemplates();
      const spec = (id: string, acceptedAt: number): JobSpec => ({ id, kind: 'vm', state: 'accepted', contextGraphId: 'target', acceptedAt });
      await seedJobs(store, templates, [spec('two-links', 1), spec('two-statuses', 2), spec('copied', 3)]);
      const payload = jobQuads(templates, spec('copied', 3)).find((quad) => quad.predicate === CONTROL_PAYLOAD)!.object;
      await store.insert([
        { subject: jobSubject('two-links'), predicate: CONTROL_HAS_REQUEST, object: iri(requestSubject('copied')), graph: GRAPH },
        { subject: jobSubject('two-statuses'), predicate: CONTROL_STATUS, object: literal('failed'), graph: GRAPH },
        // A second subject with the very same status and payload.
        { subject: jobSubject('copy'), predicate: CONTROL_STATUS, object: literal('accepted'), graph: GRAPH },
        { subject: jobSubject('copy'), predicate: CONTROL_PAYLOAD, object: payload, graph: GRAPH },
      ]);
      const publisher = new TripleStoreAsyncLiftPublisher(store);
      const ids = async (contextGraphId?: string) => (await publisher.list({ contextGraphId })).map((job) => job.jobId);
      expect(await ids()).toEqual(['two-links', 'two-statuses', 'two-statuses', 'copied', 'copied']);
      expect(await ids('target')).toEqual(await ids());
    } finally { await store.close(); }
  });
});
