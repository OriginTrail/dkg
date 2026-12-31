// @vitest-environment happy-dom

import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The hero's facts line reads publish receipts; keep this test offline.
vi.mock('../src/ui/hooks/useVmReceiptSummary.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/ui/hooks/useVmReceiptSummary.js')>()),
  useVmReceiptSummary: () => ({ summary: null, loading: false, error: null }),
}));
import { LayerContent, SubGraphDetailView, VerifiableMemoryHeroBanner } from '../src/ui/views/project/components.js';
import type { MemoryEntity } from '../src/ui/hooks/useMemoryEntities.js';
import { ProjectProfileContext } from '../src/ui/hooks/useProjectProfile.js';

function memoryEntity(uri: string, types: string[]): MemoryEntity {
  return {
    uri,
    label: uri,
    types,
    trustLevel: 'verified',
    layers: new Set(['verified']),
    subGraphs: new Set(['public']),
    properties: new Map(),
    connections: [],
  };
}

async function renderVmHero(props: {
  entities: MemoryEntity[];
  tripleCount: number;
  contextGraphId: string;
}): Promise<{ container: HTMLDivElement; unmount: () => Promise<void> }> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);

  // The banner takes Verifiable Memory's own triples; here only their count matters.
  const vmTriples = Array.from({ length: props.tripleCount }, (_, i) => ({ subject: `urn:t:${i}`, predicate: 'urn:p', object: 'urn:o' }));
  await act(async () => {
    root.render(React.createElement(VerifiableMemoryHeroBanner, { entities: props.entities, vmTriples, contextGraphId: props.contextGraphId }));
  });

  return {
    container,
    unmount: async () => {
      await act(async () => {
        root.unmount();
      });
      container.remove();
    },
  };
}

async function renderLayerContent(props: React.ComponentProps<typeof LayerContent>): Promise<{
  container: HTMLDivElement;
  unmount: () => Promise<void>;
}> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);

  await act(async () => {
    root.render(React.createElement(LayerContent, props));
  });

  return {
    container,
    unmount: async () => {
      await act(async () => {
        root.unmount();
      });
      container.remove();
    },
  };
}

describe('VerifiableMemoryHeroBanner', () => {
  beforeEach(() => {
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
    document.body.innerHTML = '';
  });

  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('shows a purposeful empty VM state instead of a zero-stat hero', async () => {
    const { container, unmount } = await renderVmHero({
      entities: [],
      tripleCount: 0,
      contextGraphId: 'cg-empty',
    });

    expect(container.querySelector('.v10-vm-empty-state')).toBeTruthy();
    expect(container.textContent).toContain('Verifiable Memory');
    expect(container.textContent).toContain('Nothing published yet');
    expect(container.textContent).toContain('No Knowledge Assets yet.');
    expect(container.textContent).toContain('Publish complete Knowledge Assets from Shared Working Memory');
    expect(container.querySelectorAll('.v10-vm-hero-stat')).toHaveLength(0);

    await unmount();
  });

  it('keeps populated stats numeric and moves the Context Graph id out of the stat row', async () => {
    const { container, unmount } = await renderVmHero({
      entities: [
        memoryEntity('asset-1', ['http://schema.org/Thing']),
        memoryEntity('asset-2', ['http://schema.org/Thing', 'http://schema.org/CreativeWork']),
      ],
      tripleCount: 1234,
      contextGraphId: 'cg-populated',
    });

    const statValues = Array.from(container.querySelectorAll('.v10-vm-hero-stats .v10-stat-strip-value'))
      .map((node) => node.textContent);

    expect(statValues).toEqual(['2', (1234).toLocaleString(), '2']);
    expect(container.querySelector('.v10-vm-hero-context')?.textContent).toContain('cg-populated');
    expect(statValues.some((value) => value?.includes('cg-populated'))).toBe(false);
    expect(container.querySelector('.v10-vm-empty-state')).toBeNull();

    await unmount();
  });

  it('uses only the VM empty hero while preserving the caller footer', async () => {
    const { container, unmount } = await renderLayerContent({
      layer: 'vm',
      entities: [],
      tripleCount: 0,
      layerTriples: [],
      contextGraphId: 'cg-empty',
      memory: {
        entities: new Map(),
        entityList: [],
        allTriples: [],
        graphTriples: [],
        trustMap: new Map(),
        counts: { wm: 0, swm: 0, vm: 0, total: 0 },
        loading: false,
        error: null,
        partial: false,
        layerStatus: { wm: 'ok', swm: 'ok', vm: 'ok' },
        refresh: () => {},
      } as any,
      activeTab: 'items',
      onTabChange: () => {},
      onSelectEntity: () => {},
      footer: React.createElement('button', null, 'View full layer'),
    });

    expect(container.querySelector('.v10-vm-empty-state')).toBeTruthy();
    expect(container.querySelector('.v10-layer-widgets-strip')).toBeNull();
    expect(container.querySelector('.v10-entity-list')).toBeNull();
    expect(container.textContent).toContain('View full layer');

    await unmount();
  });

  it('keeps the empty VM hero when another layer is partial but VM loaded successfully', async () => {
    const { container, unmount } = await renderLayerContent({
      layer: 'vm',
      entities: [],
      tripleCount: 0,
      layerTriples: [],
      contextGraphId: 'cg-partial',
      memory: {
        entities: new Map(),
        entityList: [],
        allTriples: [],
        graphTriples: [],
        trustMap: new Map(),
        counts: { wm: 0, swm: 0, vm: 0, total: 0 },
        loading: false,
        error: null,
        partial: true,
        layerStatus: { wm: 'error', swm: 'ok', vm: 'ok' },
        refresh: () => {},
      } as any,
      activeTab: 'items',
      onTabChange: () => {},
      onSelectEntity: () => {},
      footer: React.createElement('button', null, 'View full layer'),
    });

    expect(container.querySelector('.v10-vm-empty-state')).toBeTruthy();
    expect(container.textContent).toContain('Nothing published yet');
    expect(container.textContent).not.toContain('Verifiable Memory status unavailable.');
    expect(container.textContent).toContain('View full layer');

    await unmount();
  });

  it('suppresses the empty VM hero when the VM layer failed to load', async () => {
    const { container, unmount } = await renderLayerContent({
      layer: 'vm',
      entities: [],
      tripleCount: 0,
      layerTriples: [],
      contextGraphId: 'cg-vm-error',
      memory: {
        entities: new Map(),
        entityList: [],
        allTriples: [],
        graphTriples: [],
        trustMap: new Map(),
        counts: { wm: 0, swm: 0, vm: 0, total: 0 },
        loading: false,
        error: null,
        partial: false,
        layerStatus: { wm: 'error', swm: 'error', vm: 'error' },
        refresh: () => {},
      } as any,
      activeTab: 'items',
      onTabChange: () => {},
      onSelectEntity: () => {},
      footer: React.createElement('button', null, 'View full layer'),
    });

    expect(container.querySelector('.v10-vm-empty-state')).toBeNull();
    expect(container.textContent).not.toContain('Nothing published yet');
    expect(container.textContent).toContain('Verifiable Memory status unavailable.');
    expect(container.textContent).toContain('View full layer');

    await unmount();
  });
});

describe('a memory layer that shows nothing is not called empty before it was read', () => {
  beforeEach(() => {
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
    document.body.innerHTML = '';
    // The Graph tab asks the node about the graph; no answer comes, and none is needed here.
    vi.stubGlobal('fetch', () => new Promise(() => {}));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each([
    ['wm', 'Working Memory', 'items', 'No entities yet'],
    ['wm', 'Working Memory', 'graph', 'No triples in Working Memory'],
    ['wm', 'Working Memory', 'docs', 'No documents in this layer yet.'],
    ['swm', 'Shared Working Memory', 'items', 'No entities yet'],
    ['swm', 'Shared Working Memory', 'graph', 'No triples in Shared Working Memory'],
    ['swm', 'Shared Working Memory', 'docs', 'No documents in this layer yet.'],
    ['vm', 'Verifiable Memory', 'graph', 'No triples in Verifiable Memory'],
    ['vm', 'Verifiable Memory', 'docs', 'No documents in this layer yet.'],
  ] as const)('%s (%s), %s tab: loading, then unavailable with a retry, then empty', async (layer, title, activeTab, saysEmpty) => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const refresh = vi.fn();
    const show = (status: 'loading' | 'error' | 'ok', read = { loading: status === 'loading', canRetry: true }) => act(async () => {
      root.render(React.createElement(LayerContent, {
        layer,
        entities: [],
        tripleCount: 0,
        layerTriples: [],
        contextGraphId: 'cg-unread',
        memory: {
          counts: { wm: 0, swm: 0, vm: 0, total: 0 },
          ...read,
          error: null,
          layerStatus: { wm: status, swm: status, vm: status },
          refresh,
        } as any,
        activeTab,
        onTabChange: () => {},
        onSelectEntity: () => {},
      }));
    });
    const retry = () => [...container.querySelectorAll('button')].find(button => button.textContent === 'Retry');

    await show('loading');
    expect(container.textContent).toContain(`Loading ${title}…`);
    expect(container.textContent).not.toContain(saysEmpty);

    await show('error');
    expect(container.textContent).toContain(`${title} status unavailable.`);
    expect(container.textContent).not.toContain(saysEmpty);
    await act(async () => { retry()!.click(); });
    expect(refresh).toHaveBeenCalledTimes(1);
    await show('error', { loading: true, canRetry: true });
    expect((retry() as HTMLButtonElement).disabled, 'while the retry runs').toBe(true);
    await show('error', { loading: false, canRetry: false });
    expect(retry(), 'when another read cannot help').toBeUndefined();
    expect(container.textContent).toContain(`${title} status unavailable.`);

    await show('ok');
    expect(container.textContent).toContain(saysEmpty);
    expect(container.textContent).not.toContain('status unavailable');
    expect(retry()).toBeUndefined();

    await act(async () => { root.unmount(); });
    container.remove();
  });
});

describe('a sub-graph page that shows nothing is not called empty before it was read', () => {
  beforeEach(() => {
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
    document.body.innerHTML = '';
    vi.stubGlobal('fetch', () => new Promise(() => {}));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each([
    ['items', 'No entities yet'],
    ['graph', 'No triples in demo'],
    ['docs', 'No documents in this layer yet.'],
    ['timeline', 'No timeline values yet.'],
  ] as const)('%s tab: loading, then the layer that failed, then empty', async (activeTab, saysEmpty) => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    // A profile with a time field, which is what gives a sub-graph its Timeline tab.
    const profile = {
      forSubGraph: () => ({ timelinePredicate: 'urn:p:created' }), forType: () => ({}), view: () => undefined,
      chipsFor: () => [], savedQueryCatalogsFor: () => [], savedQueriesFor: () => [],
    } as any;
    const show = (wm: 'loading' | 'ok', swm: 'loading' | 'error' | 'ok') => act(async () => {
      root.render(React.createElement(ProjectProfileContext.Provider, { value: profile }, React.createElement(SubGraphDetailView, {
        slug: 'demo',
        contextGraphId: 'cg-unread',
        rawMemory: {
          entities: new Map(), entityList: [], allTriples: [], graphTriples: [], trustMap: new Map(),
          counts: { wm: 0, swm: 0, vm: 0, total: 0 }, loading: wm === 'loading', error: null, partial: false,
          layerStatus: { wm, swm, vm: 'ok' }, canRetry: true, refresh: () => {},
        } as any,
        activeTab,
        onTabChange: () => {},
        onNodeClick: () => {},
        onSelectEntity: () => {},
      })));
    });

    await show('loading', 'loading');
    expect(container.textContent).toContain('Loading Working Memory…');
    expect(container.textContent).not.toContain(saysEmpty);

    await show('ok', 'error');
    expect(container.textContent).toContain('Shared Working Memory status unavailable.');
    expect(container.textContent).not.toContain(saysEmpty);

    await show('ok', 'ok');
    expect(container.textContent).toContain(saysEmpty);

    await act(async () => { root.unmount(); });
    container.remove();
  });
});
