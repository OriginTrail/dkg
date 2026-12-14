// @vitest-environment happy-dom
//
// NOTE on mocking: PanelLeft pulls from `../src/ui/api.js` (current-agent +
// local-agent integrations) and `../src/ui/api-wrapper.js` (context graphs
// list). Both are mocked here so the test runs without a live daemon. All
// stores (layout, projects, journey, tabs) are real — they're the unit
// under test for the sidebar sections work.

import React, { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';

const fetchCurrentAgentMock = vi.fn();
const fetchLocalAgentIntegrationsMock = vi.fn();
const apiFetchContextGraphsMock = vi.fn();

vi.mock('../src/ui/api.js', async () => {
  const actual = await vi.importActual<any>('../src/ui/api.js');
  return {
    ...actual,
    fetchCurrentAgent: fetchCurrentAgentMock,
    fetchLocalAgentIntegrations: fetchLocalAgentIntegrationsMock,
  };
});

vi.mock('../src/ui/api-wrapper.js', () => ({
  api: {
    fetchContextGraphs: apiFetchContextGraphsMock,
    // BUG-007: PanelLeft now reads its agent identity from the shared
    // `useCurrentAgent` hook, which goes through `api.fetchCurrentAgent`
    // (not the named import). Wire the mock here so the hook can
    // resolve in tests without a live daemon.
    fetchCurrentAgent: fetchCurrentAgentMock,
  },
}));

async function flush(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

function sectionHeader(container: HTMLElement, label: string): HTMLButtonElement {
  const header = Array.from(
    container.querySelectorAll<HTMLButtonElement>('.v10-peer-group-header'),
  ).find((candidate) => candidate.textContent?.includes(label));
  if (!header) throw new Error(`Sidebar section not found: ${label}`);
  return header;
}

// Cross-test cleanup registry. PanelLeft spins up a 60s polling interval
// (`loadCGs`) and subscribes to `useNodeEvents` on mount — without an
// explicit unmount, those listeners + timers leak into the next test and
// can produce flaky extra mock calls (qa-lead / Codex).
const mountedRoots: Root[] = [];
const mountedContainers: HTMLElement[] = [];

describe('PanelLeft — sidebar cleanup + collapsible sections', () => {
  afterEach(() => {
    // Unmount in reverse-mount order so any teardown effects fire in the
    // expected sequence. Wrap each unmount in `act` so React's flush
    // (effects, microtasks) completes before the next test runs.
    while (mountedRoots.length > 0) {
      const root = mountedRoots.pop()!;
      const container = mountedContainers.pop()!;
      act(() => {
        root.unmount();
      });
      container.remove();
    }
  });

  beforeEach(() => {
    vi.clearAllMocks();
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
    localStorage.clear();
    Element.prototype.scrollIntoView = vi.fn();
    // useNodeEvents (used by PanelLeft) opens an EventSource on mount.
    // happy-dom doesn't ship EventSource; stub it so the hook can no-op
    // without throwing in the test container.
    (globalThis as any).EventSource = class StubEventSource {
      url: string;
      readyState = 0;
      onopen: ((e: any) => void) | null = null;
      onmessage: ((e: any) => void) | null = null;
      onerror: ((e: any) => void) | null = null;
      constructor(url: string) { this.url = url; }
      addEventListener() {}
      removeEventListener() {}
      close() {}
    };

    fetchCurrentAgentMock.mockResolvedValue({
      agentAddress: 'agent-self',
      agentDid: 'did:dkg:agent:peer-self',
      name: 'Self',
      peerId: 'peer-self',
      nodeIdentityId: 'node-self',
    });
    fetchLocalAgentIntegrationsMock.mockResolvedValue({ integrations: [] });
    apiFetchContextGraphsMock.mockResolvedValue({
      contextGraphs: [
        // assetCount intentionally set to a non-zero value — the test
        // verifies the badge is gone regardless of underlying data.
        // callerInvolved short-circuits `belongsInMyProjectsSidebar`
        // so the CG appears in the "My Context Graphs" section without
        // needing an agent-identity resolve.
        { id: 'cg-1', name: 'My First CG', assetCount: 42, callerInvolved: true },
      ],
    });
  });

  async function renderPanel(options: { graphs?: any[]; stage?: number } = {}) {
    const { PanelLeft } = await import('../src/ui/components/Shell/PanelLeft.js');
    // The panel opens the create and join dialogs; the shell renders them.
    const { ContextGraphDialogs } = await import('../src/ui/components/Shell/ContextGraphDialogs.js');
    const { useContextGraphDialogs } = await import('../src/ui/stores/contextGraphDialogs.js');
    const { useJourneyStore } = await import('../src/ui/stores/journey.js');
    const { useProjectsStore } = await import('../src/ui/stores/projects.js');
    const { useLayoutStore } = await import('../src/ui/stores/layout.js');
    useContextGraphDialogs.setState({ createOpen: false, joinOpen: false, joinContextGraphId: undefined });
    // Reset stores between tests so prior toggles don't leak.
    act(() => {
      useJourneyStore.setState({ stage: options.stage ?? 2 });
      useProjectsStore.setState({
        // `callerInvolved: true` short-circuits the My-CG membership
        // predicate (`belongsInMyProjectsSidebar`) without needing an
        // agent-identity resolve — keeps the test pure-DOM, no async.
        contextGraphs: options.graphs ?? [
          { id: 'cg-1', name: 'My First CG', assetCount: 42, callerInvolved: true } as any,
        ],
        loading: false,
        inventoryError: null,
        inventoryLoaded: false,
        activeProjectId: null,
      });
      useLayoutStore.setState({
        leftSectionMarketplaceOpen: true,
        leftSectionMyProjectsOpen: true,
        leftSectionContextOracleOpen: false,
        leftSectionIntegrationsOpen: false,
      });
    });
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mountedRoots.push(root);
    mountedContainers.push(container);
    await act(async () => {
      // The shell mounts the sidebar inside its router; the Marketplace rows read the address.
      root.render(React.createElement(MemoryRouter, null, React.createElement(PanelLeft), React.createElement(ContextGraphDialogs)));
    });
    await flush();
    await flush();
    return { container, root };
  }

  it('settles shared loading when the sidebar collapses during an inventory request', async () => {
    let reply!: (value: any) => void;
    apiFetchContextGraphsMock.mockImplementationOnce(() => new Promise(resolve => { reply = resolve; }));
    const { root } = await renderPanel();
    const { useProjectsStore } = await import('../src/ui/stores/projects.js');
    expect(useProjectsStore.getState().loading).toBe(true);
    await act(async () => { root.render(null); });
    expect(useProjectsStore.getState().loading).toBe(false);
    await act(async () => { reply({ contextGraphs: [] }); });
    expect(useProjectsStore.getState().loading).toBe(false);
  });

  it('a dashboard retry recovers the shared inventory error in the mounted sidebar too', async () => {
    apiFetchContextGraphsMock.mockRejectedValue(new Error('list unavailable'));
    const { container } = await renderPanel();
    const { useMyContextGraphs } = await import('../src/ui/hooks/useMyContextGraphs.js');
    let mine!: ReturnType<typeof useMyContextGraphs>;
    function DashboardProbe() { mine = useMyContextGraphs(); return null; }
    const probeContainer = document.createElement('div'); document.body.appendChild(probeContainer);
    const probeRoot = createRoot(probeContainer); mountedRoots.push(probeRoot); mountedContainers.push(probeContainer);
    await act(async () => { probeRoot.render(React.createElement(DashboardProbe)); });
    await flush();
    expect(container.querySelector('[role="alert"]')).not.toBeNull();
    expect(mine.cgsError).toContain('list unavailable');
    apiFetchContextGraphsMock.mockResolvedValue({ contextGraphs: [{ id: 'recovered', name: 'Recovered graph', callerInvolved: true }] });
    await act(async () => { await mine.retry(); });
    expect(mine.cgsError).toBeNull();
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(container.textContent).toContain('Recovered graph');
    expect(apiFetchContextGraphsMock).toHaveBeenCalledTimes(2);
  });

  it('clears an anonymous inventory before a failed authenticated refresh', async () => {
    const { container } = await renderPanel();
    const { refreshContextGraphInventory } = await import('../src/ui/hooks/useContextGraphInventory.js');
    const { useProjectsStore } = await import('../src/ui/stores/projects.js');
    expect(container.textContent).toContain('My First CG');
    window.__DKG_TOKEN__ = 'new-auth-context';
    apiFetchContextGraphsMock.mockRejectedValueOnce(new Error('authenticated list unavailable'));
    try {
      await act(async () => { await refreshContextGraphInventory(true); });
      expect(useProjectsStore.getState().contextGraphs).toEqual([]);
      expect(useProjectsStore.getState().inventoryError).toContain('authenticated list unavailable');
      expect(useProjectsStore.getState().loading).toBe(false);
      expect(container.textContent).not.toContain('My First CG');
    } finally {
      delete window.__DKG_TOKEN__;
    }
  });

  it.each(['graphs', 'identity'])('shows an actionable cold-load %s failure instead of a false empty state', async (endpoint) => {
    apiFetchContextGraphsMock.mockResolvedValue({ contextGraphs: [] });
    const failed = endpoint === 'graphs' ? apiFetchContextGraphsMock : fetchCurrentAgentMock;
    failed.mockRejectedValueOnce(new Error(`${endpoint} unavailable`));
    const { container } = await renderPanel({ graphs: [], stage: 1 });
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('Couldn’t load context graphs');
    expect(container.textContent).not.toContain('No context graphs yet');
    expect(container.textContent).not.toContain('No context graphs in this section yet.');
    await act(async () => { sectionHeader(container, 'Public graphs').click(); });
    expect(container.textContent).not.toContain('Discovered public graphs will appear here');
    await act(async () => { sectionHeader(container, 'Public graphs').click(); });
    const retry = Array.from(container.querySelectorAll('button')).find(button => button.textContent === 'Retry');
    expect(retry).toBeTruthy();
    await act(async () => { retry!.click(); });
    await flush();
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(container.textContent).toContain('No context graphs yet');
  });

  it('keeps the last graph list visible and marks it stale after refresh failure', async () => {
    apiFetchContextGraphsMock.mockRejectedValueOnce(new Error('list unavailable'));
    const { container } = await renderPanel();
    expect(container.textContent).toContain('My First CG');
    // The group keeps the last list, with one error line and Retry under it (no box at the top).
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('Couldn’t load context graphs');
    expect(container.querySelector('.v10-journey-empty-card')).toBeNull();
  });

  it('does not show empty onboarding while the list is still loading', async () => {
    apiFetchContextGraphsMock.mockImplementationOnce(() => new Promise(() => {}));
    const { container } = await renderPanel({ graphs: [], stage: 1 });
    expect(container.textContent).toContain('Loading context graphs');
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(container.textContent).not.toContain('No context graphs yet');
  });

  it('does not render the in-panel ◂ collapse button (global header toggle is the sole control)', async () => {
    const { container } = await renderPanel();
    expect(container.querySelector('.v10-collapse-btn')).toBeNull();
    // And the unicode glyph isn't rendered anywhere else (it would
    // appear if a stray dev forgot to clean up the constant).
    expect(container.textContent || '').not.toContain('◂');
  });

  it('does not render entity-count badges next to context-graph rows', async () => {
    const { container } = await renderPanel();
    expect(container.querySelector('.v10-tree-section-badge')).toBeNull();
    // The row itself renders (it's the CG we seeded), so the absence
    // is not just "nothing rendered at all".
    expect(container.textContent).toContain('My First CG');
  });

  it('offers one restore button when Context Graphs are hidden', async () => {
    localStorage.setItem('v10:hiddenProjectIds', JSON.stringify(['cg-1']));
    const { container } = await renderPanel();
    expect(container.querySelectorAll('.v10-tree-show-hidden').length).toBe(1);
    localStorage.removeItem('v10:hiddenProjectIds');
  });

  it('renders the graph and integration section headers with the v10-peer-group pattern', async () => {
    const { container } = await renderPanel();
    const headers = container.querySelectorAll('.v10-peer-group-header');
    expect(headers.length).toBe(3);
    const labels = Array.from(container.querySelectorAll('.v10-peer-group-label')).map((el) => el.textContent);
    expect(labels).toEqual(['My context graphs', 'Public graphs', 'Integrations']);
  });

  it('hides Marketplace until the feature flag is set', async () => {
    const { container } = await renderPanel();
    expect(container.textContent).not.toContain('Marketplace');
  });

  it('renders Marketplace as an expandable icon tree when the feature is enabled', async () => {
    localStorage.setItem('dkg-marketplace-enabled', '1');
    const { container } = await renderPanel();
    const marketplaceHeader = sectionHeader(container, 'NS Marketplace');
    expect(marketplaceHeader.getAttribute('aria-expanded')).toBe('true');
    // A screen reader hears the full name with the short one it sees.
    expect(marketplaceHeader.getAttribute('aria-label')).toBe('Neuro-Symbolic Marketplace (NS Marketplace)');

    const items = container.querySelector('.v10-sidebar-marketplace-items');
    expect(items?.textContent).toContain('Browse');
    expect(items?.textContent).toContain('Plans');
    expect(items?.textContent).toContain('Access');
    expect(items?.textContent).toContain('Operate');
    expect(items?.querySelector('.lucide-store')).toBeTruthy();
    expect(items?.querySelector('.lucide-clipboard-list')).toBeTruthy();
    expect(items?.querySelector('.lucide-key-round')).toBeTruthy();
    expect(items?.querySelector('.lucide-activity')).toBeTruthy();
  });

  it('expands "My Context Graphs" by default and keeps secondary groups collapsed', async () => {
    const { container } = await renderPanel();
    const myCgHeader = sectionHeader(container, 'My context graphs');
    const publicHeader = sectionHeader(container, 'Public graphs');
    const integrationsHeader = sectionHeader(container, 'Integrations');
    expect(myCgHeader.getAttribute('aria-expanded')).toBe('true');
    expect(publicHeader.getAttribute('aria-expanded')).toBe('false');
    expect(integrationsHeader.getAttribute('aria-expanded')).toBe('false');
    // My CG body should be in the DOM (chevron expanded class + a row).
    expect(container.querySelector('.v10-peer-group-chevron.expanded')).toBeTruthy();
    expect(container.textContent).toContain('My First CG');
    // Integrations body should NOT be in the DOM (lazy mount).
    expect(container.textContent).not.toContain('Agents');
  });

  it('discloses each section\'s body from its header, mounted only while open, so Integrations polls only then', async () => {
    localStorage.setItem('dkg-marketplace-enabled', '1');
    const { container } = await renderPanel();
    for (const label of ['NS Marketplace', 'My context graphs', 'Public graphs', 'Integrations']) {
      const header = sectionHeader(container, label);
      const wasOpen = header.getAttribute('aria-expanded') === 'true';
      const bodyId = header.getAttribute('aria-controls');
      expect(bodyId).toBeTruthy();
      expect(!!container.querySelector(`[id="${bodyId}"]`)).toBe(wasOpen);
      await act(async () => { header.click(); });
      await flush();
      expect(sectionHeader(container, label).getAttribute('aria-expanded')).toBe(String(!wasOpen));
      const body = container.querySelector(`[id="${bodyId}"]`);
      expect(!!body).toBe(!wasOpen);
      if (body) expect(body.classList.contains('v10-peer-group-body')).toBe(true);
      if (label === 'Integrations') expect(fetchLocalAgentIntegrationsMock).toHaveBeenCalledTimes(1);
      await act(async () => { sectionHeader(container, label).click(); });
      expect(!!container.querySelector(`[id="${bodyId}"]`)).toBe(wasOpen);
    }
    // Collapsed again, Integrations' body is gone and its poll with it.
    expect(fetchLocalAgentIntegrationsMock).toHaveBeenCalledTimes(1);
    expect(container.textContent).not.toContain('No agents detected.');
  });

  it('toggling a section updates the layout store and persists to localStorage', async () => {
    const { useLayoutStore } = await import('../src/ui/stores/layout.js');
    const { container } = await renderPanel();
    // Sanity: initial store state matches DOM.
    expect(useLayoutStore.getState().leftSectionMarketplaceOpen).toBe(true);
    expect(useLayoutStore.getState().leftSectionMyProjectsOpen).toBe(true);
    expect(useLayoutStore.getState().leftSectionIntegrationsOpen).toBe(false);

    await act(async () => {
      sectionHeader(container, 'Integrations').click();
    });
    expect(useLayoutStore.getState().leftSectionIntegrationsOpen).toBe(true);
    // The persist() helper debounces with a 150ms setTimeout; wait it out
    // so the assertion sees the resolved write.
    await new Promise((resolve) => setTimeout(resolve, 200));
    const persistedRaw = localStorage.getItem('dkg-layout');
    expect(persistedRaw).toBeTruthy();
    const persisted = JSON.parse(persistedRaw as string);
    expect(persisted.leftSectionIntegrationsOpen).toBe(true);
    expect(persisted.leftSectionMyProjectsOpen).toBe(true);
  });

  it('still renders the "My Context Graphs" header when the membership filter yields zero (with empty-body hint)', async () => {
    // qa-lead Pass 1 #2: at stage>=2 with CGs that all live in the
    // Public graphs group (no callerInvolved match), the sidebar must
    // still surface the My CG header so the user has a visible anchor —
    // otherwise it shrinks to a lone collapsed "Integrations" toggle.
    const { PanelLeft } = await import('../src/ui/components/Shell/PanelLeft.js');
    const { useJourneyStore } = await import('../src/ui/stores/journey.js');
    const { useProjectsStore } = await import('../src/ui/stores/projects.js');
    const { useLayoutStore } = await import('../src/ui/stores/layout.js');
    apiFetchContextGraphsMock.mockResolvedValue({
      contextGraphs: [{ id: 'cg-x', name: 'Catalog Only CG', callerInvolved: false } as any],
    });
    act(() => {
      useJourneyStore.setState({ stage: 2 });
      useProjectsStore.setState({
        contextGraphs: [{ id: 'cg-x', name: 'Catalog Only CG', callerInvolved: false } as any],
        loading: false,
        inventoryError: null,
        inventoryLoaded: false,
        activeProjectId: null,
      });
      useLayoutStore.setState({
        leftSectionMarketplaceOpen: true,
        leftSectionMyProjectsOpen: true,
        leftSectionContextOracleOpen: false,
        leftSectionIntegrationsOpen: false,
      });
    });
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mountedRoots.push(root);
    mountedContainers.push(container);
    await act(async () => {
      root.render(React.createElement(PanelLeft));
    });
    await flush();
    await flush();

    const labels = Array.from(container.querySelectorAll('.v10-peer-group-label')).map((el) => el.textContent);
    expect(labels).toContain('My context graphs');
    expect(container.textContent).toContain('No context graphs in this section yet.');
    // The catalog-only CG should NOT render as a row in this section.
    expect(container.textContent).not.toContain('Catalog Only CG');
  });

  it('explains that discovered public graphs are browseable before subscription', async () => {
    const { container } = await renderPanel();

    await act(async () => {
      sectionHeader(container, 'Public graphs').click();
    });

    expect(container.textContent).toContain('Discovered public graphs will appear here');
    expect(container.textContent).toContain('subscribe by ID');
  });

  it('renders a successfully synchronized public graph in Public graphs', async () => {
    const { container } = await renderPanel();
    const { useProjectsStore } = await import('../src/ui/stores/projects.js');
    act(() => {
      useProjectsStore.setState({
        contextGraphs: [{
          id: 'public-ready',
          name: 'Public Ready Graph',
          accessPolicy: 'public',
          callerInvolved: false,
          subscribed: true,
          synced: true,
          sharedMemorySynced: true,
          metaSynced: true,
        } as any],
      });
    });

    await act(async () => {
      sectionHeader(container, 'Public graphs').click();
    });

    expect(container.textContent).toContain('Public Ready Graph');
  });

  it('clears the previous project target when browsing a passive public catalogue result', async () => {
    const { container } = await renderPanel();
    const { useProjectsStore } = await import('../src/ui/stores/projects.js');
    const { useTabsStore } = await import('../src/ui/stores/tabs.js');
    act(() => {
      useProjectsStore.setState({
        contextGraphs: [
          {
            id: 'private-active',
            name: 'Previously Active Private Graph',
            accessPolicy: 'private',
            callerInvolved: true,
            subscribed: true,
            synced: true,
          } as any,
          {
            id: 'public-passive',
            name: 'Passive Public Graph',
            accessPolicy: 'public',
            callerInvolved: false,
            subscribed: false,
            synced: false,
          } as any,
        ],
        activeProjectId: 'private-active',
      });
      useTabsStore.setState({
        tabs: [{ id: 'dashboard', label: 'Dashboard', closable: false }],
        activeTabId: 'dashboard',
      });
    });

    await act(async () => {
      sectionHeader(container, 'Public graphs').click();
    });

    const browseButton = container.querySelector(
      'button[aria-label="Browse Passive Public Graph"]',
    ) as HTMLButtonElement | null;
    const subscribeButton = container.querySelector(
      'button[aria-label="Subscribe to Passive Public Graph"]',
    ) as HTMLButtonElement | null;
    expect(browseButton).toBeTruthy();
    expect(subscribeButton).toBeTruthy();

    await act(async () => { browseButton!.click(); });
    expect(useTabsStore.getState().activeTabId).toBe('project:public-passive');
    expect(useProjectsStore.getState().activeProjectId).toBeNull();

    await act(async () => { subscribeButton!.click(); });
    // The sidebar's modals render on document.body, outside the panel.
    expect(container.querySelector('[role="dialog"]')).toBeNull();
    expect(document.body.querySelector('[role="dialog"]')).toBeTruthy();
    expect(
      (document.body.querySelector('#dkg-cg-invite') as HTMLTextAreaElement).value,
    ).toBe('public-passive');
    expect(document.body.querySelector('.v10-modal-btn.primary')?.textContent).toBe('Subscribe');
  });

  it('keeps Browse passive with the routing hook mounted, while picking a working graph still targets it', async () => {
    const { PanelLeft } = await import('../src/ui/components/Shell/PanelLeft.js');
    const { useShellRouting } = await import('../src/ui/hooks/useShellRouting.js');
    const { useProjectsStore } = await import('../src/ui/stores/projects.js');
    const { useTabsStore } = await import('../src/ui/stores/tabs.js');
    const { useLayoutStore } = await import('../src/ui/stores/layout.js');
    act(() => {
      useProjectsStore.setState({ loading: false, inventoryError: null, inventoryLoaded: false, activeProjectId: null });
      useTabsStore.setState({ tabs: [{ id: 'dashboard', label: 'Dashboard', closable: false }], activeTabId: 'dashboard' });
      useLayoutStore.setState({ leftSectionMyProjectsOpen: true, leftSectionContextOracleOpen: true, leftSectionIntegrationsOpen: false });
    });
    function Routing() { useShellRouting(); return null; }
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mountedRoots.push(root);
    mountedContainers.push(container);
    await act(async () => {
      root.render(React.createElement(MemoryRouter, { initialEntries: ['/'] },
        React.createElement(PanelLeft), React.createElement(Routing)));
    });
    await flush();
    await flush();
    // The sidebar's mount-time load has settled: now the graphs this case is about.
    act(() => {
      useProjectsStore.setState({
        contextGraphs: [
          { id: 'mine', name: 'My Working Graph', accessPolicy: 'private', callerInvolved: true, subscribed: true, synced: true } as any,
          { id: 'public-passive', name: 'Passive Public Graph', accessPolicy: 'public', callerInvolved: false, subscribed: false, synced: false } as any,
        ],
        activeProjectId: 'mine',
      });
    });
    await flush();

    // Browse a catalogue graph in Public graphs: its tab opens, and the chat target stays empty.
    await act(async () => { (container.querySelector('button[aria-label="Browse Passive Public Graph"]') as HTMLButtonElement).click(); });
    await flush();
    expect(useTabsStore.getState().activeTabId).toBe('project:public-passive');
    expect(useProjectsStore.getState().activeProjectId).toBeNull();

    // Pick a working graph in My Context Graphs: it becomes the target.
    const mine = [...container.querySelectorAll<HTMLElement>('.v10-tree-section-header')].find(el => el.textContent?.includes('My Working Graph'))!;
    await act(async () => { mine.click(); });
    await flush();
    expect(useProjectsStore.getState().activeProjectId).toBe('mine');

    // Back to the catalogue graph's tab through history: still passive.
    await act(async () => { useTabsStore.getState().setActiveTab('project:public-passive'); });
    await flush();
    expect(useProjectsStore.getState().activeProjectId).toBeNull();
  });

  it('section headers point at their body containers via aria-controls', async () => {
    const { container } = await renderPanel();
    const myCgHeader = sectionHeader(container, 'My context graphs');
    const publicHeader = sectionHeader(container, 'Public graphs');
    const integrationsHeader = sectionHeader(container, 'Integrations');
    const myCgControls = myCgHeader.getAttribute('aria-controls');
    const publicControls = publicHeader.getAttribute('aria-controls');
    const integrationsControls = integrationsHeader.getAttribute('aria-controls');
    expect(myCgControls).toBeTruthy();
    expect(publicControls).toBeTruthy();
    expect(integrationsControls).toBeTruthy();
    // The id pointed at by aria-controls of the (open) My CG header
    // must exist in the DOM. `useId()` returns ids shaped like ":r0:"
    // which aren't valid CSS selectors — use getElementById, not
    // querySelector (Codex).
    expect(document.getElementById(myCgControls!)).toBeTruthy();
    // Public graphs and Integrations are collapsed by default, so their
    // bodies are unmounted. aria-controls may still reference them.
    expect(document.getElementById(publicControls!)).toBeNull();
    expect(document.getElementById(integrationsControls!)).toBeNull();
  });

  it('opening Integrations triggers the local-integrations fetch; closing it halts further polls', async () => {
    // qa-lead Pass 2 #10 + Codex follow-up: validate the design claim
    // that `IntegrationsSectionBody` only polls while mounted by
    // actually advancing past the 30s setInterval after collapse.
    // `shouldAdvanceTime: true` lets microtask/render flushes still
    // resolve on real time, while explicit advanceTimersByTime jumps
    // the polling clock — so a leaked setInterval would visibly bump
    // the mock call count.
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const { container } = await renderPanel();
      const integrationsHeader = sectionHeader(container, 'Integrations');

      // Open Integrations — the body mounts and fires its first fetch.
      await act(async () => {
        integrationsHeader.click();
      });
      await flush();
      expect(fetchLocalAgentIntegrationsMock.mock.calls.length).toBeGreaterThanOrEqual(1);
      const callsAfterOpen = fetchLocalAgentIntegrationsMock.mock.calls.length;

      // Close it — the body unmounts and React's effect cleanup should
      // clear the 30s setInterval.
      await act(async () => {
        integrationsHeader.click();
      });
      await flush();
      expect(container.textContent).not.toContain('Agents');

      // Advance past the polling interval. If cleanup leaked, the
      // setInterval callback would queue another loadLocal() and the
      // call count would bump. Mock-call counting is sync so no need
      // to flush microtasks for the assertion. NB: 31_000 sits BELOW
      // PanelLeft's separate `setInterval(loadCGs, 60_000)` (which calls
      // `fetchContextGraphs`, not `fetchLocalAgentIntegrations`, so the
      // mock we assert on would be unaffected even if it fired). Keep
      // this gap if either constant moves — the polling-halt cleanup
      // proof depends on advancing *just enough* to fire Integrations
      // polling but not the unrelated CG-list refresh.
      await act(async () => {
        vi.advanceTimersByTime(31_000);
      });
      expect(fetchLocalAgentIntegrationsMock.mock.calls.length).toBe(callsAfterOpen);
    } finally {
      vi.useRealTimers();
    }
  });

  it('hydrates section open-state defaults when a pre-existing dkg-layout blob lacks the new fields', async () => {
    // Simulates an upgrade from before PR7: the user already has a
    // `dkg-layout` blob with the original fields but no
    // sidebar-section fields. The layout store's loadPersisted should
    // backfill them with their defaults so the user doesn't
    // boot into a broken state.
    vi.resetModules();
    localStorage.setItem('dkg-layout', JSON.stringify({
      leftCollapsed: false,
      rightCollapsed: false,
      bottomCollapsed: true,
      leftWidth: 240,
      rightWidth: 360,
      bottomHeight: 200,
      // Intentionally no sidebar-section state fields.
    }));
    const { useLayoutStore } = await import('../src/ui/stores/layout.js');
    expect(useLayoutStore.getState().leftSectionMyProjectsOpen).toBe(true);
    expect(useLayoutStore.getState().leftSectionContextOracleOpen).toBe(false);
    expect(useLayoutStore.getState().leftSectionIntegrationsOpen).toBe(false);
  });
});
