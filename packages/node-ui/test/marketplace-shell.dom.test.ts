// @vitest-environment happy-dom
// The marketplace section inside the shell: the real sidebar, centre panel and
// address routing, mounted under the app's catch-all route, on the fixture
// node. Each sidebar row opens its own view, loaded from the node, and the
// address follows; a deep link to an enabled section lands on its view.
import React, { act } from 'react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from 'react-router-dom';
import { PanelLeft } from '../src/ui/components/Shell/PanelLeft.js';
import { PanelCenter } from '../src/ui/components/Shell/PanelCenter.js';
import { useShellRouting } from '../src/ui/hooks/useShellRouting.js';
import { useTabsStore } from '../src/ui/stores/tabs.js';
import { TABS_STORAGE_KEY, restoreWorkspace } from '../src/ui/stores/tabsWorkspace.js';
import { useLayoutStore } from '../src/ui/stores/layout.js';
import { useProjectsStore } from '../src/ui/stores/projects.js';
import { MARKETPLACE_FLAG_KEY, activateMarketplaceFromUrl } from '../src/ui/marketplace/tabs.js';
import { useSubpages } from '../src/ui/marketplace/subpages.js';
import { fixtureFetch } from '../src/ui/marketplace/api/fixture-node.js';
import { byTestId, click, mount, unmountAll } from './helpers/marketplace-render.js';
import { json, waitUntil } from './helpers/marketplace-nodes.js';

// The shell opens on the dashboard, which has its own suites and reads half
// the node; a stand-in keeps this suite on the marketplace.
vi.mock('../src/ui/views/DashboardView.js', () => ({
  DashboardView: () => React.createElement('div', { 'data-testid': 'dashboard' }, 'Dashboard'),
}));

// Every page opens in the one "NS Marketplace" centre tab; the address names the page.
const VIEWS = [
  { row: 'Overview', path: '/marketplace', page: 'overview', view: 'mkt-overview', loaded: 'ok' },
  { row: 'Browse', path: '/marketplace/browse', page: 'browse', view: 'mkt-marketplace', loaded: 'ok' },
  { row: 'Plans', path: '/marketplace/plans', page: 'plans', view: 'mkt-plans', loaded: 'active' },
  { row: 'Access', path: '/marketplace/access', page: 'access', view: 'mkt-access', loaded: 'ok' },
  { row: 'Operate', path: '/marketplace/operate', page: 'operate', view: 'mkt-operate', loaded: 'active' },
] as const;

/** The fixture node: its marketplace, and the little the sidebar reads besides (status, an empty graph list, the agent). */
function shellNode(): void {
  const marketplace = fixtureFetch('active');
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const { pathname } = new URL(url, 'http://node.localhost');
    if (pathname === '/api/status') return json({ ok: true });
    if (pathname === '/api/context-graph/list') return json({ contextGraphs: [] });
    if (pathname === '/api/agent/identity') return json({ agentAddress: '0x00000000000000000000000000000000000000a1', agentDid: 'did:dkg:agent:fixture', name: 'Fixture agent', peerId: 'fixture-peer', nodeIdentityId: '7' });
    return marketplace(input, init);
  });
  // The sidebar listens for node events; the fixture node sends none.
  vi.stubGlobal('EventSource', class {
    readyState = 0;
    onopen = null;
    onmessage = null;
    onerror = null;
    addEventListener(): void {}
    removeEventListener(): void {}
    close(): void {}
  });
}

/** What AppShell mounts for the address, with the path it ends up on kept in `at`. */
function shellAt(path: string, at: { current: string; back?: () => void }): React.ReactElement {
  function Shell() {
    at.current = useLocation().pathname;
    const navigate = useNavigate();
    at.back = () => navigate(-1);
    useShellRouting();
    return React.createElement(React.Fragment, null, React.createElement(PanelLeft), React.createElement(PanelCenter));
  }
  return React.createElement(MemoryRouter, { initialEntries: [path] },
    React.createElement(Routes, null, React.createElement(Route, { path: '*', element: React.createElement(Shell) })));
}

/** A row of the sidebar's Marketplace section, and nothing else (the tab bar has buttons named the same). */
function row(shell: HTMLElement, label: string): HTMLButtonElement {
  const found = Array.from(shell.querySelectorAll<HTMLButtonElement>('.v10-sidebar-marketplace-items button')).find((b) => b.textContent?.trim() === label);
  if (!found) throw new Error(`no Marketplace row "${label}" in the sidebar`);
  return found;
}

/** A workspace saved before the pages shared one tab, restored as the app restores it on load. */
function restoreSaved(saved: { tabs: { id: string; label: string }[]; activeTabId: string; recentlyClosed?: { id: string; label: string }[] }): void {
  localStorage.setItem(TABS_STORAGE_KEY, JSON.stringify(saved));
  useTabsStore.setState(restoreWorkspace(localStorage));
}

/** The view is loaded from the node, and it is the only marketplace view on show. */
async function showsOnly(shell: HTMLElement, v: (typeof VIEWS)[number]): Promise<void> {
  await waitUntil(() => byTestId(shell, v.view)?.getAttribute('data-state') === v.loaded, `${v.row} to show its view, loaded`);
  for (const other of VIEWS) if (other !== v) expect(byTestId(shell, other.view)).toBeNull();
}

function expectAt(shell: HTMLElement, at: { current: string }, v: (typeof VIEWS)[number]): void {
  expect(at.current).toBe(v.path);
  expect(useTabsStore.getState().activeTabId).toBe('marketplace');
  // One marketplace tab, whichever page it shows.
  expect(useTabsStore.getState().tabs.map((t) => t.id)).toEqual(['dashboard', 'marketplace']);
  expect(shell.querySelector('.v10-center-tab.active')?.textContent).toBe('NS Marketplace');
  expect(shell.querySelector('.v10-center-tab.active')?.getAttribute('aria-label')).toBe('Neuro-Symbolic Marketplace (NS Marketplace)');
  for (const other of VIEWS) expect(row(shell, other.row).getAttribute('aria-current')).toBe(other === v ? 'page' : null);
}

describe('marketplace in the shell', () => {
  // The views load as their tabs open; loading their modules once here keeps
  // the first open of each from racing its timeout. The shell still opens each
  // through its own loader.
  beforeAll(async () => {
    await Promise.all([
      import('../src/ui/marketplace/views/OverviewView.js'),
      import('../src/ui/marketplace/views/MarketplaceView.js'),
      import('../src/ui/marketplace/views/PlansView.js'),
      import('../src/ui/marketplace/views/AccessView.js'),
      import('../src/ui/marketplace/views/OperateView.js'),
    ]);
  }, 30_000);

  beforeEach(() => {
    localStorage.removeItem(TABS_STORAGE_KEY);
    useTabsStore.setState({ tabs: [{ id: 'dashboard', label: 'Dashboard', closable: false }], activeTabId: 'dashboard', locations: {} });
    useSubpages.setState({ browse: 'services', plans: 'epoch', operate: 'services' });
    useProjectsStore.setState({ activeProjectId: null });
    useLayoutStore.setState({ leftSectionMarketplaceOpen: true, leftSectionMyProjectsOpen: true, leftSectionContextOracleOpen: false, leftSectionIntegrationsOpen: false });
    shellNode();
  });

  afterEach(async () => {
    await unmountAll();
    window.history.replaceState({}, '', '/');
  });

  it('opens Overview, Browse, Plans, Access and Operate from their sidebar rows, each its own view in the one tab, and the address follows', async () => {
    localStorage.setItem(MARKETPLACE_FLAG_KEY, '1');
    const at = { current: '' };
    const shell = await mount(shellAt('/', at));
    expect(byTestId(shell, 'dashboard')).not.toBeNull();
    expect(at.current).toBe('/');
    for (const v of VIEWS) {
      await click(row(shell, v.row));
      await showsOnly(shell, v);
      expect(byTestId(shell, 'dashboard')).toBeNull();
      expectAt(shell, at, v);
    }
  });

  it.each(VIEWS)('lands a deep link to $path on its view, once the section is enabled', async (v) => {
    localStorage.setItem(MARKETPLACE_FLAG_KEY, '1');
    const at = { current: '' };
    const shell = await mount(shellAt(v.path, at));
    await showsOnly(shell, v);
    expectAt(shell, at, v);
  });

  it('takes Back to the page before, in the same tab', async () => {
    localStorage.setItem(MARKETPLACE_FLAG_KEY, '1');
    const at: { current: string; back?: () => void } = { current: '' };
    const shell = await mount(shellAt('/', at));
    const [, , plans, access] = VIEWS;
    await click(row(shell, plans.row));
    await showsOnly(shell, plans);
    await click(row(shell, access.row));
    await showsOnly(shell, access);
    await act(async () => { at.back?.(); });
    await showsOnly(shell, plans);
    expectAt(shell, at, plans);
  });

  it('restores a saved per-page tab as the one tab on its page, from the root address', async () => {
    localStorage.setItem(MARKETPLACE_FLAG_KEY, '1');
    // Reloaded at `/`: the address comes from the restored workspace alone.
    restoreSaved({ tabs: [{ id: 'marketplace-operate', label: 'Operate' }], activeTabId: 'marketplace-operate' });
    expect(useTabsStore.getState().tabs.map((t) => t.id)).toEqual(['dashboard', 'marketplace']);
    const at = { current: '' };
    const shell = await mount(shellAt('/', at));
    const operate = VIEWS[4];
    await showsOnly(shell, operate);
    expectAt(shell, at, operate);
  });

  it('opens the page of an inactive saved per-page tab chosen in the tab bar', async () => {
    localStorage.setItem(MARKETPLACE_FLAG_KEY, '1');
    restoreSaved({ tabs: [{ id: 'marketplace-plans', label: 'Plans' }], activeTabId: 'dashboard' });
    const at = { current: '' };
    const shell = await mount(shellAt('/', at));
    expect(byTestId(shell, 'dashboard')).not.toBeNull();
    // What the tab bar does on a click.
    await act(async () => { useTabsStore.getState().setActiveTab('marketplace'); });
    const plans = VIEWS[2];
    await showsOnly(shell, plans);
    expectAt(shell, at, plans);
  });

  it('merges several saved per-page tabs into one tab, on the active one\'s page', async () => {
    localStorage.setItem(MARKETPLACE_FLAG_KEY, '1');
    restoreSaved({
      tabs: [{ id: 'marketplace-plans', label: 'Plans' }, { id: 'marketplace-access', label: 'Access' }],
      activeTabId: 'marketplace-access',
      recentlyClosed: [{ id: 'marketplace-operate', label: 'Operate' }],
    });
    // The closed one is the same tab, which is open: it isn't offered again.
    expect(useTabsStore.getState().recentlyClosed).toEqual([]);
    const at = { current: '' };
    const shell = await mount(shellAt('/', at));
    const access = VIEWS[3];
    await showsOnly(shell, access);
    expectAt(shell, at, access);
  });

  it('restores an active Overview tab on Overview, with an old per-page tab open beside it', async () => {
    localStorage.setItem(MARKETPLACE_FLAG_KEY, '1');
    restoreSaved({ tabs: [{ id: 'marketplace', label: 'NS Marketplace' }, { id: 'marketplace-plans', label: 'Plans' }], activeTabId: 'marketplace' });
    const at = { current: '' };
    const shell = await mount(shellAt('/', at));
    const overview = VIEWS[0];
    await showsOnly(shell, overview);
    expectAt(shell, at, overview);
  });

  it('closes the one tab for good after restoring a saved per-page tab', async () => {
    localStorage.setItem(MARKETPLACE_FLAG_KEY, '1');
    restoreSaved({ tabs: [{ id: 'marketplace-plans', label: 'Plans' }], activeTabId: 'dashboard' });
    const at = { current: '' };
    const shell = await mount(shellAt('/marketplace/access', at));
    await showsOnly(shell, VIEWS[3]);
    await act(async () => { useTabsStore.getState().closeTab('marketplace'); });
    await waitUntil(() => at.current === '/', 'the address to go to the dashboard');
    expect(useTabsStore.getState().tabs.map((t) => t.id)).toEqual(['dashboard']);
    expect(useTabsStore.getState().activeTabId).toBe('dashboard');
    expect(byTestId(shell, 'dashboard')).not.toBeNull();
  });

  it('reopens the marketplace tab on the page it showed before a reload', async () => {
    localStorage.setItem(MARKETPLACE_FLAG_KEY, '1');
    // Plans was the page; the saved workspace has the one marketplace tab active.
    useTabsStore.setState({ locations: { marketplace: '/marketplace/plans' } });
    useTabsStore.setState({ tabs: [{ id: 'dashboard', label: 'Dashboard', closable: false }, { id: 'marketplace', label: 'NS Marketplace', closable: true }], activeTabId: 'marketplace' });
    const at = { current: '' };
    const shell = await mount(shellAt('/', at));
    const plans = VIEWS[2];
    await showsOnly(shell, plans);
    expectAt(shell, at, plans);
  });

  it('goes back to its page after another tab, and keeps it for a reload made from that tab', async () => {
    localStorage.setItem(MARKETPLACE_FLAG_KEY, '1');
    const at = { current: '' };
    const shell = await mount(shellAt('/marketplace', at));
    const plans = VIEWS[2];
    await click(row(shell, plans.row));
    await showsOnly(shell, plans);
    expect(JSON.parse(localStorage.getItem(TABS_STORAGE_KEY)!).locations).toEqual({ marketplace: '/marketplace/plans' });
    await act(async () => { useTabsStore.getState().setActiveTab('dashboard'); });
    expect(at.current).toBe('/');
    await act(async () => { useTabsStore.getState().setActiveTab('marketplace'); });
    await showsOnly(shell, plans);
    expectAt(shell, at, plans);
  });

  it('opens the marketplace tab on its saved page when chosen after a reload on another tab', async () => {
    localStorage.setItem(MARKETPLACE_FLAG_KEY, '1');
    useTabsStore.setState({ locations: { marketplace: '/marketplace/plans' } });
    useTabsStore.setState({ tabs: [{ id: 'dashboard', label: 'Dashboard', closable: false }, { id: 'marketplace', label: 'NS Marketplace', closable: true }], activeTabId: 'dashboard' });
    const at = { current: '' };
    const shell = await mount(shellAt('/', at));
    expect(byTestId(shell, 'dashboard')).not.toBeNull();
    await act(async () => { useTabsStore.getState().setActiveTab('marketplace'); });
    const plans = VIEWS[2];
    await showsOnly(shell, plans);
    expectAt(shell, at, plans);
  });

  it('lets a marketplace address win over the saved page', async () => {
    localStorage.setItem(MARKETPLACE_FLAG_KEY, '1');
    useTabsStore.setState({ locations: { marketplace: '/marketplace/plans' } });
    const at = { current: '' };
    const shell = await mount(shellAt('/marketplace/access', at));
    const access = VIEWS[3];
    await showsOnly(shell, access);
    expectAt(shell, at, access);
  });

  it('switches the page inside the one tab from a link on Overview, and Back returns to Overview', async () => {
    localStorage.setItem(MARKETPLACE_FLAG_KEY, '1');
    useSubpages.setState({ plans: 'history' });
    const at: { current: string; back?: () => void } = { current: '' };
    const shell = await mount(shellAt('/marketplace', at));
    const [overview, , plans] = VIEWS;
    await showsOnly(shell, overview);
    await click(byTestId(shell, 'mkt-ov-open-plans') as HTMLElement);
    await showsOnly(shell, plans);
    expectAt(shell, at, plans);
    // The link names the sub-page it opens.
    expect(useSubpages.getState().plans).toBe('epoch');
    await act(async () => { at.back?.(); });
    await showsOnly(shell, overview);
    expectAt(shell, at, overview);
  });

  it('lands a first visit through a link that enables the section on the view it names', async () => {
    // As the app starts: the link's ?marketplace turns the section on before anything renders.
    window.history.replaceState({}, '', '/marketplace/access?marketplace');
    activateMarketplaceFromUrl();
    const at = { current: '' };
    const shell = await mount(shellAt('/marketplace/access?marketplace', at));
    const access = VIEWS[3];
    await showsOnly(shell, access);
    expectAt(shell, at, access);
  });
});
