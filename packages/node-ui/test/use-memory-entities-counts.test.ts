// @vitest-environment happy-dom

import React, { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { useMemoryEntities } from '../src/ui/hooks/useMemoryEntities.js';

vi.mock('../src/ui/lib/nodeEventStream.js', () => import('./helpers/event-source-stream.js'));

const RDF_TYPE = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type';
const MENTIONS = 'http://schema.org/mentions';
const PROFILE_QUERY_CATALOG = 'http://dkg.io/ontology/profile/QueryCatalog';

class MockEventSource {
  static instances: MockEventSource[] = [];
  readonly listeners = new Map<string, Array<(e: MessageEvent) => void>>();
  constructor(readonly url: string) { MockEventSource.instances.push(this); }
  addEventListener(t: string, l: (e: MessageEvent) => void) {
    const a = this.listeners.get(t) ?? [];
    a.push(l);
    this.listeners.set(t, a);
  }
  close() {}
}

function typeBinding(subject: string, graph: string) {
  return {
    s: { value: subject },
    p: { value: RDF_TYPE },
    o: { value: 'http://schema.org/Thing' },
    g: { value: graph },
  };
}

function uriBinding(subject: string, predicate: string, object: string, graph: string) {
  return {
    s: { value: subject },
    p: { value: predicate },
    o: { value: object },
    g: { value: graph },
  };
}

function Probe({ id, includeQueryCatalog = false }: { id: string; includeQueryCatalog?: boolean }) {
  const memory = useMemoryEntities(id, { includeQueryCatalog });
  return React.createElement('div', {
    id: 'probe',
    'data-loading': String(memory.loading),
    'data-wm': String(memory.counts.wm),
    'data-swm': String(memory.counts.swm),
    'data-vm': String(memory.counts.vm),
    'data-total': String(memory.counts.total),
    'data-current-layers': memory.entityList.map(e => `${e.uri}:${e.trustLevel}`).join('|'),
  });
}

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe('useMemoryEntities canonical layer counts', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    MockEventSource.instances = [];
    (globalThis as any).EventSource = MockEventSource;
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
      const { sparql = '', contextGraphId = 'cg' } =
        JSON.parse(String(init?.body ?? '{}')) as { sparql?: string; contextGraphId?: string };
      if (sparql.includes('FILTER(isBlank(?s) || isBlank(?o))')) {
        return { ok: true, json: async () => ({ result: { bindings: [] } }) } as Response;
      }
      const isVm = sparql.includes('_verifiable_memory_meta');
      const isCatalogQuery = sparql.includes(PROFILE_QUERY_CATALOG);
      const isCatalogSwm = isCatalogQuery && sparql.includes('/meta/_shared_memory/');
      // PR #818 sweep 3 — WM SPARQL now contains `STRENDS(...,
      // "/_meta")` for the meta-exclusion filter, so the SWM
      // detection needs the discriminating clause that's still
      // SWM-exclusive: the `/_shared_memory` tail check.
      const isSwm = !isVm && sparql.includes('STRENDS(STR(?g), "/_shared_memory")');
      const graphBase = `did:dkg:context-graph:${contextGraphId}`;
      const bindings = isCatalogQuery
        ? isCatalogSwm
          ? [typeBinding('urn:test:query-catalog', `${graphBase}/meta/_shared_memory/0xabc/0`)]
          : []
        : isVm
        ? [
            typeBinding('urn:test:verified', graphBase),
            typeBinding('urn:test:full-pipeline', graphBase),
          ]
        : isSwm
          ? [
              typeBinding('urn:test:promoted', `${graphBase}/notes/_shared_memory`),
              typeBinding('urn:test:full-pipeline', `${graphBase}/notes/_shared_memory`),
            ]
          : [
              typeBinding('urn:test:promoted', `${graphBase}/notes/assertion/agent/a-1`),
              typeBinding('urn:test:full-pipeline', `${graphBase}/notes/assertion/agent/a-1`),
              typeBinding('urn:test:draft', `${graphBase}/notes/assertion/agent/a-2`),
              typeBinding('urn:test:draft', `${graphBase}/docs/assertion/agent/a-3`),
              uriBinding('urn:test:draft', MENTIONS, 'urn:test:object-only', `${graphBase}/docs/assertion/agent/a-3`),
            ];
      return {
        ok: true,
        json: async () => ({ result: { bindings } }),
      } as Response;
    }));
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  it('counts each visible entity once in its current highest layer', async () => {
    await act(async () => {
      root.render(React.createElement(Probe, { id: 'cg-counts' }));
    });
    await flush();

    const el = container.querySelector('#probe')!;
    expect(el.getAttribute('data-loading')).toBe('false');
    expect(el.getAttribute('data-wm')).toBe('1');
    expect(el.getAttribute('data-swm')).toBe('1');
    expect(el.getAttribute('data-vm')).toBe('2');
    expect(el.getAttribute('data-total')).toBe('4');
    expect(el.getAttribute('data-current-layers')).toContain('urn:test:promoted:shared');
    expect(el.getAttribute('data-current-layers')).toContain('urn:test:full-pipeline:verified');
    expect(el.getAttribute('data-current-layers')).not.toContain('urn:test:object-only');

    const queryBodies = vi.mocked(fetch).mock.calls
      .map(([, init]) => JSON.parse(String(init?.body ?? '{}')) as { sparql?: string; includeContextGraphPartitions?: boolean });
    expect(queryBodies).toHaveLength(9); // Inventory, bounded IRI rows, and complete blank edges per nonempty layer.
    expect(queryBodies.every(body => body.includeContextGraphPartitions === true)).toBe(true);

    const vmRequest = vi.mocked(fetch).mock.calls
      .map(([, init]) => JSON.parse(String(init?.body ?? '{}')) as { sparql?: string })
      .find(body => body.sparql?.includes('_verifiable_memory_meta'));
    expect(vmRequest?.sparql).toContain('STR(?g) != "did:dkg:context-graph:cg-counts/meta"');
    expect(vmRequest?.sparql).toContain('!CONTAINS(STR(?g), "/meta/")');

    // PR #818 Codex sweep 3 (ux-lead Finding 1 verdict) — WM and
    // SWM SPARQL queries gain the same meta-namespace exclusions VM
    // already enforces. Profile artifacts (prof:* — project profile
    // configuration) live under `<cg>/meta/...` and are loaded by
    // `useProjectProfile` directly via its own SPARQL; without the
    // upstream filter here they also leak into `memory.entityList`,
    // becoming "root entities" in every consumer downstream (the
    // GH #806 family root cause).
    const wmRequest = vi.mocked(fetch).mock.calls
      .map(([, init]) => JSON.parse(String(init?.body ?? '{}')) as { sparql?: string })
      .find(body => body.sparql?.includes('CONTAINS(STR(?g), "/assertion/")'));
    expect(wmRequest?.sparql).toContain('STR(?g) != "did:dkg:context-graph:cg-counts/meta"');
    expect(wmRequest?.sparql).toContain('!CONTAINS(STR(?g), "/meta/")');
    expect(wmRequest?.sparql).toContain('!STRENDS(STR(?g), "/_meta")');

    const swmRequest = vi.mocked(fetch).mock.calls
      .map(([, init]) => JSON.parse(String(init?.body ?? '{}')) as { sparql?: string })
      .find(body => body.sparql?.includes('STRENDS(STR(?g), "/_shared_memory")'));
    expect(swmRequest?.sparql).toContain('STR(?g) != "did:dkg:context-graph:cg-counts/meta/_shared_memory"');
    expect(swmRequest?.sparql).toContain('!CONTAINS(STR(?g), "/meta/")');
  });

  it('loads the query-catalog branch only after visibility is enabled', async () => {
    await act(async () => {
      root.render(React.createElement(Probe, { id: 'cg-catalog-toggle' }));
    });
    await flush();

    let el = container.querySelector('#probe')!;
    expect(el.getAttribute('data-current-layers')).not.toContain('urn:test:query-catalog');
    expect(vi.mocked(fetch).mock.calls.some(([, init]) =>
      String(init?.body ?? '').includes(PROFILE_QUERY_CATALOG))).toBe(false);

    await act(async () => {
      root.render(React.createElement(Probe, {
        id: 'cg-catalog-toggle',
        includeQueryCatalog: true,
      }));
    });
    await flush();

    el = container.querySelector('#probe')!;
    expect(el.getAttribute('data-current-layers')).toContain('urn:test:query-catalog:shared');
    const catalogRequests = vi.mocked(fetch).mock.calls
      .map(([, init]) => JSON.parse(String(init?.body ?? '{}')) as { sparql?: string })
      .filter(body => body.sparql?.includes(PROFILE_QUERY_CATALOG));
    expect(catalogRequests).toHaveLength(4); // WM/SWM inventories, then IRI rows and blank edges for the populated SWM catalog.
    expect(catalogRequests.some(body => body.sparql?.includes('/meta/assertion/'))).toBe(true);
    expect(catalogRequests.some(body => body.sparql?.includes('/meta/_working_memory/'))).toBe(true);
    expect(catalogRequests.some(body => body.sparql?.includes('/meta/_shared_memory/'))).toBe(true);
    expect(catalogRequests.every(body => !body.sparql?.includes('assertionGraph'))).toBe(true);
  });
});
