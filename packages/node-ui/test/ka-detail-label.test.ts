// @vitest-environment happy-dom

import React from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { KADetailView, TrailEvent } from '../src/ui/views/project/components.js';
import { layerNoun } from '../src/ui/views/project/helpers.js';
import { ProjectProfileContext, type ProjectProfile } from '../src/ui/hooks/useProjectProfile.js';
import { AgentsContext, type AgentsData } from '../src/ui/hooks/useAgents.js';
import type { MemoryEntity } from '../src/ui/hooks/useMemoryEntities.js';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

describe('layerNoun', () => {
  it('uses entities for WM/SWM and knowledge assets for VM', () => {
    expect(layerNoun('wm', 1)).toBe('Entity');
    expect(layerNoun('wm', 2)).toBe('Entities');
    expect(layerNoun('swm', 1)).toBe('Entity');
    expect(layerNoun('swm', 2)).toBe('Entities');
    expect(layerNoun('vm', 1)).toBe('Knowledge Asset');
    expect(layerNoun('vm', 2)).toBe('Knowledge Assets');
  });
});

const profile: ProjectProfile = {
  contextGraphId: 'cg-test',
  displayName: 'Context graph Test',
  primaryColor: '#64748b',
  accentColor: '#22c55e',
  subGraphs: [],
  typeBindings: [],
  views: [],
  filterChips: [],
  queryCatalogs: [],
  savedQueries: [],
  loading: false,
  forSubGraph: () => undefined,
  forType: typeIri => ({
    typeIri,
    label: typeIri.split(/[/#]/).pop() ?? typeIri,
    color: '#64748b',
  }),
  view: () => undefined,
  chipsFor: () => [],
  savedQueryCatalogsFor: () => [],
  savedQueriesFor: () => [],
};

const agents: AgentsData = {
  agents: new Map(),
  list: [],
  loading: false,
  get: () => undefined,
  openAgent: vi.fn(),
};

const entity: MemoryEntity = {
  uri: 'urn:entity:working',
  label: 'Working entity',
  types: ['http://schema.org/Thing'],
  trustLevel: 'working',
  layers: new Set(['working']),
  subGraphs: new Set(),
  properties: new Map(),
  connections: [],
};

function query(selector: string): HTMLElement {
  const el = document.querySelector<HTMLElement>(selector);
  if (!el) throw new Error(`Missing element ${selector}`);
  return el;
}

describe('KADetailView navigation label', () => {
  let root: Root;

  beforeEach(async () => {
    // The view reads its provenance records; there are none here.
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ result: { bindings: [] } })));
    document.body.innerHTML = '<div id="root"></div>';
    const container = query('#root');
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    document.body.innerHTML = '';
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it('links back to the Context Graph and calls onClose', async () => {
    const onClose = vi.fn();
    await act(async () => {
      root.render(
        React.createElement(ProjectProfileContext.Provider, { value: profile },
          React.createElement(AgentsContext.Provider, { value: agents },
            React.createElement(KADetailView, {
              entity,
              allEntities: new Map([[entity.uri, entity]]),
              allTriples: [],
              onNavigate: vi.fn(),
              onClose,
              contextGraphId: 'cg-test',
              onRefresh: vi.fn(),
            }))),
      );
    });

    const back = query('button.ds-crumb');
    expect(back.textContent).toBe('Context graph');
    
    await act(async () => {
      back.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('uses layer-aware nouns in the detail header', async () => {
    const render = async (testEntity: MemoryEntity) => {
      await act(async () => {
        root.render(
          React.createElement(ProjectProfileContext.Provider, { value: profile },
            React.createElement(AgentsContext.Provider, { value: agents },
              React.createElement(KADetailView, {
                entity: testEntity,
                allEntities: new Map([[testEntity.uri, testEntity]]),
                allTriples: [],
                onNavigate: vi.fn(),
                onClose: vi.fn(),
                contextGraphId: 'cg-test',
                onRefresh: vi.fn(),
              }))),
        );
      });
    };

    await render({ ...entity, trustLevel: 'working', layers: new Set(['working']) });
    expect(query('.v10-ka-label').textContent).toBe('Entity');

    await render({ ...entity, uri: 'urn:entity:shared', trustLevel: 'shared', layers: new Set(['shared']) });
    expect(query('.v10-ka-label').textContent).toBe('Entity');

    await render({ ...entity, uri: 'urn:entity:verified', trustLevel: 'verified', layers: new Set(['verified']) });
    expect(query('.v10-ka-label').textContent).toBe('Knowledge Asset');
  });

  it('renders provenance timestamps in the event header without requiring an agent', async () => {
    const at = '2026-05-23T12:34:00.000Z';

    await act(async () => {
      root.render(React.createElement(TrailEvent, {
        toneClass: 'created',
        title: 'Created in Working Memory',
        actionWord: 'Created',
        agent: null,
        agentUri: null,
        at,
      }));
    });

    const timestamp = query('.v10-ka-event-time') as HTMLTimeElement;
    expect(timestamp.tagName).toBe('TIME');
    expect(timestamp.dateTime).toBe(at);
    expect(timestamp.textContent).toContain('2026');
    expect(document.querySelector('.v10-ka-event-attribution')).toBeNull();
  });

  it('omits provenance timestamp chrome when a lifecycle step has no timestamp', async () => {
    await act(async () => {
      root.render(React.createElement(TrailEvent, {
        toneClass: 'shared',
        title: 'Promoted to Shared Working Memory',
        actionWord: 'Promoted',
        agent: null,
        agentUri: null,
        at: null,
      }));
    });

    expect(document.querySelector('.v10-ka-event-time')).toBeNull();
    expect(query('.v10-ka-event-title').textContent).toContain('Promoted to Shared Working Memory');
  });
});
