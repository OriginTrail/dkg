// @vitest-environment happy-dom

import React, { act } from 'react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import {
  useProjectActivity,
  buildActivityId,
  type ActivityItem,
  type ActivityEvent,
} from '../src/ui/hooks/useProjectActivity.js';
import {
  buildMemoryEntities,
  type LayeredTriple,
  type MemoryEntity,
} from '../src/ui/hooks/useMemoryEntities.js';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const RDF_TYPE = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type';
const DC_CREATED = 'http://purl.org/dc/terms/created';
const PROV_AUTHOR = 'http://www.w3.org/ns/prov#wasAttributedTo';
const TYPE_DECISION = 'http://dkg.io/ontology/decisions/Decision';
const TYPE_TASK = 'http://dkg.io/ontology/tasks/Task';
const SCHEMA_NAME = 'http://schema.org/name';

interface CapturedItem {
  id: string;
  uri: string;
  event: ActivityEvent;
  kindUri: string | null;
  at: string | null;
  author: string | null;
  clickable: boolean;
}

function Probe({
  entities,
  opts,
}: {
  entities: MemoryEntity[];
  opts?: Parameters<typeof useProjectActivity>[1];
}) {
  const { items, hasMore } = useProjectActivity(entities, opts);
  const dump: CapturedItem[] = items.map(toCaptured);
  return React.createElement('div', {
    id: 'probe',
    'data-items': JSON.stringify(dump),
    'data-has-more': hasMore ? 'true' : 'false',
  });
}

function toCaptured(item: ActivityItem): CapturedItem {
  return {
    id: item.id,
    uri: item.entity.uri,
    event: item.event,
    kindUri: item.kindUri,
    at: item.at?.toISOString() ?? null,
    author: item.authorUri,
    clickable: item.clickable,
  };
}

function entitiesFrom(triples: LayeredTriple[]): MemoryEntity[] {
  return [...buildMemoryEntities(triples).values()];
}

function readItems(container: HTMLElement): CapturedItem[] {
  const probe = container.querySelector('#probe');
  if (!probe) return [];
  try {
    return JSON.parse(probe.getAttribute('data-items') ?? '[]');
  } catch {
    return [];
  }
}

describe('useProjectActivity — N6 event classification', () => {
  let root: Root;
  let container: HTMLDivElement;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  // The whole point of N6: an imported entity (timestamp + non-typed
  // rdf:type) used to be silently dropped by the ACTIVITY_TYPES gate,
  // so a CG full of imported knowledge read "No activity yet" on the
  // Overview. It must now surface as an 'added' row.
  it('surfaces an imported entity as an `added` activity row even without a typed activity kind', () => {
    const triples: LayeredTriple[] = [
      // An imported document — has dcterms:created but is not a
      // Decision/Task/PR/Issue/Commit, so the original feed dropped it.
      { subject: 'urn:doc:1', predicate: RDF_TYPE, object: 'http://schema.org/Article', layer: 'working' },
      { subject: 'urn:doc:1', predicate: SCHEMA_NAME, object: '"Imported Doc"', layer: 'working' },
      { subject: 'urn:doc:1', predicate: DC_CREATED, object: '"2026-05-20T10:00:00Z"', layer: 'working' },
    ];
    act(() => {
      root.render(React.createElement(Probe, { entities: entitiesFrom(triples) }));
    });
    const items = readItems(container);
    expect(items).toHaveLength(1);
    expect(items[0].event).toBe('added');
    expect(items[0].kindUri).toBe(null);
    expect(items[0].uri).toBe('urn:doc:1');
    expect(items[0].at).toBe('2026-05-20T10:00:00.000Z');
  });

  // The historical decision/task/PR/issue/commit shape must keep
  // producing `typed` rows — AgentProfileView and the existing feed
  // empty-state would regress otherwise.
  it('preserves `typed` rows for entities matching ACTIVITY_TYPES', () => {
    const triples: LayeredTriple[] = [
      { subject: 'urn:decision:1', predicate: RDF_TYPE, object: TYPE_DECISION, layer: 'working' },
      { subject: 'urn:decision:1', predicate: SCHEMA_NAME, object: '"Pick a name"', layer: 'working' },
      { subject: 'urn:decision:1', predicate: DC_CREATED, object: '"2026-05-21T10:00:00Z"', layer: 'working' },
    ];
    act(() => {
      root.render(React.createElement(Probe, { entities: entitiesFrom(triples) }));
    });
    const items = readItems(container);
    expect(items).toHaveLength(1);
    expect(items[0].event).toBe('typed');
    expect(items[0].kindUri).toBe(TYPE_DECISION);
  });

  // Mixed feed: typed rows AND added rows interleave, sorted by
  // timestamp newest-first.
  it('interleaves `typed` and `added` rows under one sort axis (newest-first)', () => {
    const triples: LayeredTriple[] = [
      { subject: 'urn:doc:older',  predicate: RDF_TYPE, object: 'http://schema.org/Article', layer: 'working' },
      { subject: 'urn:doc:older',  predicate: DC_CREATED, object: '"2026-05-20T08:00:00Z"', layer: 'working' },
      { subject: 'urn:task:newer', predicate: RDF_TYPE, object: TYPE_TASK, layer: 'working' },
      { subject: 'urn:task:newer', predicate: DC_CREATED, object: '"2026-05-22T08:00:00Z"', layer: 'working' },
    ];
    act(() => {
      root.render(React.createElement(Probe, { entities: entitiesFrom(triples) }));
    });
    const items = readItems(container);
    expect(items.map(i => i.uri)).toEqual(['urn:task:newer', 'urn:doc:older']);
    expect(items[0].event).toBe('typed');
    expect(items[1].event).toBe('added');
  });

  // includeUndated:false (the Overview "recent activity" path) must
  // still drop entities with no timestamp — N6's broadening is not a
  // license to swamp the recent feed with un-dated imports.
  it('with includeUndated:false drops entities with no timestamp (Overview path)', () => {
    const triples: LayeredTriple[] = [
      { subject: 'urn:doc:no-date', predicate: RDF_TYPE, object: 'http://schema.org/Article', layer: 'working' },
      { subject: 'urn:doc:no-date', predicate: SCHEMA_NAME, object: '"Undated"', layer: 'working' },
      { subject: 'urn:doc:dated',   predicate: RDF_TYPE, object: 'http://schema.org/Article', layer: 'working' },
      { subject: 'urn:doc:dated',   predicate: DC_CREATED, object: '"2026-05-22T08:00:00Z"', layer: 'working' },
    ];
    act(() => {
      root.render(React.createElement(Probe, {
        entities: entitiesFrom(triples),
        opts: { includeUndated: false },
      }));
    });
    const items = readItems(container);
    expect(items.map(i => i.uri)).toEqual(['urn:doc:dated']);
  });

  // includeUndated:true (default) used to require an entity to match
  // ACTIVITY_TYPES to enter the Undated bucket — that gate is still
  // wanted there, since the bucket is for "authored work I can't sort
  // temporally", not "every random entity in the project".
  it('with includeUndated:true keeps only typed entities when timestamp is missing', () => {
    const triples: LayeredTriple[] = [
      { subject: 'urn:doc:no-date',  predicate: RDF_TYPE, object: 'http://schema.org/Article', layer: 'working' },
      { subject: 'urn:doc:no-date',  predicate: SCHEMA_NAME, object: '"Untyped undated"', layer: 'working' },
      { subject: 'urn:task:no-date', predicate: RDF_TYPE, object: TYPE_TASK, layer: 'working' },
      { subject: 'urn:task:no-date', predicate: SCHEMA_NAME, object: '"Typed undated"', layer: 'working' },
    ];
    act(() => {
      root.render(React.createElement(Probe, {
        entities: entitiesFrom(triples),
        opts: { includeUndated: true },
      }));
    });
    const items = readItems(container);
    // Only the typed entity. The plain Article without a timestamp
    // doesn't surface — otherwise the feed would balloon to every
    // untyped entity ever imported.
    expect(items.map(i => i.uri)).toEqual(['urn:task:no-date']);
    expect(items[0].event).toBe('typed');
  });

  // typeIri filter must keep behaving as today — AgentProfileView's
  // per-type stat chips select by IRI and expect a single-kind slice.
  it('typeIri filter drops `added` rows and pins to the requested typed kind', () => {
    const triples: LayeredTriple[] = [
      { subject: 'urn:doc:1',      predicate: RDF_TYPE, object: 'http://schema.org/Article', layer: 'working' },
      { subject: 'urn:doc:1',      predicate: DC_CREATED, object: '"2026-05-20T08:00:00Z"', layer: 'working' },
      { subject: 'urn:decision:1', predicate: RDF_TYPE, object: TYPE_DECISION, layer: 'working' },
      { subject: 'urn:decision:1', predicate: DC_CREATED, object: '"2026-05-21T08:00:00Z"', layer: 'working' },
      { subject: 'urn:task:1',     predicate: RDF_TYPE, object: TYPE_TASK, layer: 'working' },
      { subject: 'urn:task:1',     predicate: DC_CREATED, object: '"2026-05-22T08:00:00Z"', layer: 'working' },
    ];
    act(() => {
      root.render(React.createElement(Probe, {
        entities: entitiesFrom(triples),
        opts: { typeIri: TYPE_DECISION },
      }));
    });
    const items = readItems(container);
    expect(items.map(i => i.uri)).toEqual(['urn:decision:1']);
    expect(items[0].event).toBe('typed');
  });

  // agentUri filter respects author attribution on added rows too —
  // an import attributed to alice@example should pass `agentUri=alice`.
  it('agentUri filter applies to both `typed` and `added` rows', () => {
    const triples: LayeredTriple[] = [
      { subject: 'urn:doc:1', predicate: RDF_TYPE, object: 'http://schema.org/Article', layer: 'working' },
      { subject: 'urn:doc:1', predicate: DC_CREATED, object: '"2026-05-20T08:00:00Z"', layer: 'working' },
      { subject: 'urn:doc:1', predicate: PROV_AUTHOR, object: 'did:dkg:agent:alice', layer: 'working' },
      { subject: 'urn:doc:2', predicate: RDF_TYPE, object: 'http://schema.org/Article', layer: 'working' },
      { subject: 'urn:doc:2', predicate: DC_CREATED, object: '"2026-05-21T08:00:00Z"', layer: 'working' },
      { subject: 'urn:doc:2', predicate: PROV_AUTHOR, object: 'did:dkg:agent:bob', layer: 'working' },
    ];
    act(() => {
      root.render(React.createElement(Probe, {
        entities: entitiesFrom(triples),
        opts: { agentUri: 'did:dkg:agent:alice' },
      }));
    });
    const items = readItems(container);
    expect(items.map(i => i.uri)).toEqual(['urn:doc:1']);
    expect(items[0].author).toBe('did:dkg:agent:alice');
  });

  // PR #694 Comment 14 — the joiner pushes `excludeEvents: ['added']`
  // down into base when lifecycle is supplying its own bundle-level
  // created rows. Verify base honours the filter at source (during the
  // loop, before sort+slice) so older typed rows survive a flood of
  // imports ranking above them.
  it('excludeEvents drops matching rows during the loop, leaving the slice for the rest', () => {
    const triples: LayeredTriple[] = [];
    // 50 imports, newest first.
    for (let i = 0; i < 50; i++) {
      const ts = new Date(Date.UTC(2026, 4, 25 - i, 12, 0, 0)).toISOString();
      triples.push(
        { subject: `urn:doc:${i}`, predicate: RDF_TYPE, object: 'http://schema.org/Article', layer: 'working' },
        { subject: `urn:doc:${i}`, predicate: DC_CREATED, object: `"${ts}"`, layer: 'working' },
      );
    }
    // 5 typed Decision rows, older than all imports.
    for (let i = 0; i < 5; i++) {
      const ts = new Date(Date.UTC(2026, 3, 5 - i, 12, 0, 0)).toISOString();
      triples.push(
        { subject: `urn:decision:${i}`, predicate: RDF_TYPE, object: TYPE_DECISION, layer: 'working' },
        { subject: `urn:decision:${i}`, predicate: DC_CREATED, object: `"${ts}"`, layer: 'working' },
      );
    }
    act(() => {
      root.render(React.createElement(Probe, {
        entities: entitiesFrom(triples),
        opts: { limit: 10, excludeEvents: ['added'] },
      }));
    });
    const items = readItems(container);
    // Without excludeEvents, the 10-cap window would have been all
    // imports. With the filter at source, the 5 typed rows are kept
    // and there's no `'added'` row in the slice.
    expect(items).toHaveLength(5);
    expect(items.every(i => i.event === 'typed')).toBe(true);
    expect(items.map(i => i.uri).sort()).toEqual([
      'urn:decision:0',
      'urn:decision:1',
      'urn:decision:2',
      'urn:decision:3',
      'urn:decision:4',
    ]);
  });

  // PR #694 Comment 15 — `hasMore` from the base hook is the pre-slice,
  // post-filter overflow signal so the joiner can propagate an honest
  // saturation indicator on non-lifecycle paths too.
  it('hasMore is true when the post-filter row count exceeds limit, false otherwise', () => {
    const triples: LayeredTriple[] = [];
    for (let i = 0; i < 12; i++) {
      const ts = new Date(Date.UTC(2026, 4, 1, 12, i, 0)).toISOString();
      triples.push(
        { subject: `urn:doc:${i}`, predicate: RDF_TYPE, object: 'http://schema.org/Article', layer: 'working' },
        { subject: `urn:doc:${i}`, predicate: DC_CREATED, object: `"${ts}"`, layer: 'working' },
      );
    }
    const entities = entitiesFrom(triples);

    // limit < count → hasMore true
    act(() => {
      root.render(React.createElement(Probe, { entities, opts: { limit: 10 } }));
    });
    expect(container.querySelector('#probe')?.getAttribute('data-has-more')).toBe('true');

    // limit === count → hasMore false (boundary)
    act(() => {
      root.render(React.createElement(Probe, { entities, opts: { limit: 12 } }));
    });
    expect(container.querySelector('#probe')?.getAttribute('data-has-more')).toBe('false');

    // limit > count → hasMore false
    act(() => {
      root.render(React.createElement(Probe, { entities, opts: { limit: 100 } }));
    });
    expect(container.querySelector('#probe')?.getAttribute('data-has-more')).toBe('false');
  });
});

// ─── N6 part 2 — promotion events ───────────────────────────────

import {
  useProjectActivityEvents,
} from '../src/ui/hooks/useProjectActivity.js';

function ProbeEvents({
  entities,
  opts,
}: {
  entities: MemoryEntity[];
  opts?: Parameters<typeof useProjectActivityEvents>[1];
}) {
  // PR #694 Comment 13 — joiner returns `{ items, hasMore }` now;
  // existing tests in this block read items only.
  const { items } = useProjectActivityEvents(entities, opts);
  const dump: CapturedItem[] = items.map(toCaptured);
  return React.createElement('div', {
    id: 'probe',
    'data-items': JSON.stringify(dump),
  });
}

describe('useProjectActivityEvents — promotion events (N6 part 2)', () => {
  let root: Root;
  let container: HTMLDivElement;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  it('merges repeated promotion events with independent agent attribution', () => {
    const base = {
      kind: 'promoted' as const, subjectUri: 'urn:same', agentUri: 'did:dkg:agent:bob',
      publishedAt: '2026-05-22T10:00:00Z',
    };
    const events = [
      { ...base, eventUri: 'urn:op:1' },
      { ...base, eventUri: 'urn:op:2', publishedAt: '2026-05-22T11:00:00Z' },
      { ...base, eventUri: 'urn:op:3', agentUri: 'did:dkg:agent:alice' },
    ];
    act(() => root.render(React.createElement(ProbeEvents, {
      entities: [], opts: { lifecycleEvents: events, agentUri: base.agentUri },
    })));
    const items = readItems(container);
    expect(items.map(i => i.event)).toEqual(['promoted', 'promoted']);
    expect(items[0].id).toContain('urn:op:2');
    expect(items[1].id).toContain('urn:op:1');
  });

  it('without a timeline returns the same items as useProjectActivity', () => {
    const triples: LayeredTriple[] = [
      { subject: 'urn:doc:1', predicate: RDF_TYPE, object: 'http://schema.org/Article', layer: 'working' },
      { subject: 'urn:doc:1', predicate: DC_CREATED, object: '"2026-05-22T08:00:00Z"', layer: 'working' },
    ];
    act(() => {
      root.render(React.createElement(ProbeEvents, {
        entities: entitiesFrom(triples),
        opts: {},
      }));
    });
    const items = readItems(container);
    expect(items.map(i => i.event)).toEqual(['added']);
  });
});

// `buildActivityId` is a pure helper exported alongside the joiner.
// These unit tests pin its contract — id stability across renders,
// per-event discrimination (Code1), and per-root distinctness for
// promotion events (Code4).
describe('buildActivityId — id contract', () => {
  it('returns the same id for the same (event, subject, at) tuple', () => {
    const at = new Date('2026-05-22T10:00:00Z');
    expect(buildActivityId('added', 'urn:e:1', at)).toBe(buildActivityId('added', 'urn:e:1', at));
  });

  it('produces distinct ids for the same subject with different event kinds (Code1)', () => {
    const at = new Date('2026-05-22T10:00:00Z');
    expect(buildActivityId('added', 'urn:e:1', at)).not.toBe(buildActivityId('promoted', 'urn:e:1', at));
  });

  it('produces distinct ids for two roots from the same op + timestamp (Code4)', () => {
    const at = new Date('2026-05-22T10:00:00Z');
    const idA = buildActivityId('promoted', 'urn:op:multi', at, 'urn:e:root-a');
    const idB = buildActivityId('promoted', 'urn:op:multi', at, 'urn:e:root-b');
    expect(idA).not.toBe(idB);
  });

  it('omits the rootUri segment when it equals the subjectUri (entity-derived rows)', () => {
    const at = new Date('2026-05-22T10:00:00Z');
    const withRoot = buildActivityId('added', 'urn:e:1', at, 'urn:e:1');
    const withoutRoot = buildActivityId('added', 'urn:e:1', at);
    expect(withRoot).toBe(withoutRoot);
  });
});
