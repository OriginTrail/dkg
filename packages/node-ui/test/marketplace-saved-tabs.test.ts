// @vitest-environment happy-dom
//
// A workspace saved before the NS Marketplace pages shared one centre tab:
// the tab store, loaded fresh as on a reload, turns the old per-page tabs
// into the one tab and keeps their page for it to open on.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const TABS_KEY = 'dkg-tabs-v1';
const saved = () => JSON.parse(localStorage.getItem(TABS_KEY)!);

async function loadFresh() {
  vi.resetModules();
  const tabs = await import('../src/ui/stores/tabs.js');
  const locations = await import('../src/ui/lib/tabLocations.js');
  // Where the marketplace tab opens after this reload.
  return { useTabsStore: tabs.useTabsStore, marketplaceAt: () => locations.tabLocation('marketplace') };
}

describe('restoring old per-page marketplace tabs', () => {
  beforeEach(() => { localStorage.clear(); localStorage.setItem('dkg-marketplace-enabled', '1'); });
  afterEach(() => localStorage.clear());

  it('opens one marketplace tab on the active old tab\'s page', async () => {
    localStorage.setItem(TABS_KEY, JSON.stringify({
      tabs: [{ id: 'marketplace-plans', label: 'Plans' }, { id: 'settings', label: 'Settings' }, { id: 'marketplace-operate', label: 'Operate' }],
      activeTabId: 'marketplace-operate',
      recentlyClosed: [{ id: 'marketplace-access', label: 'Access' }],
    }));
    const { useTabsStore, marketplaceAt } = await loadFresh();
    const state = useTabsStore.getState();
    expect(state.tabs.map((t) => t.id)).toEqual(['dashboard', 'marketplace', 'settings']);
    expect(state.tabs[1].label).toBe('NS Marketplace');
    expect(state.activeTabId).toBe('marketplace');
    expect(state.recentlyClosed).toEqual([]);
    // One snapshot: the migrated tabs and the tab's address together.
    expect(saved()).toMatchObject({ activeTabId: 'marketplace', locations: { marketplace: '/marketplace/operate' } });
    expect(marketplaceAt()).toBe('/marketplace/operate');
  });

  it('takes the first open old tab\'s page when another tab was active', async () => {
    localStorage.setItem(TABS_KEY, JSON.stringify({ tabs: [{ id: 'settings', label: 'Settings' }, { id: 'marketplace-access', label: 'Access' }], activeTabId: 'settings' }));
    const { useTabsStore, marketplaceAt } = await loadFresh();
    expect(useTabsStore.getState().activeTabId).toBe('settings');
    expect(marketplaceAt()).toBe('/marketplace/access');
  });

  it('keeps a recently closed old tab as the one tab, to reopen on its page', async () => {
    localStorage.setItem(TABS_KEY, JSON.stringify({ tabs: [], activeTabId: 'dashboard', recentlyClosed: [{ id: 'marketplace-plans', label: 'Plans' }] }));
    const { useTabsStore, marketplaceAt } = await loadFresh();
    expect(useTabsStore.getState().recentlyClosed).toEqual([{ id: 'marketplace', label: 'NS Marketplace', closable: true }]);
    expect(marketplaceAt()).toBe('/marketplace/plans');
  });

  it('opens on the page saved by the new tab when there are no old tabs', async () => {
    localStorage.setItem(TABS_KEY, JSON.stringify({ tabs: [{ id: 'marketplace', label: 'NS Marketplace' }], activeTabId: 'marketplace', locations: { marketplace: '/marketplace/plans' } }));
    const { useTabsStore, marketplaceAt } = await loadFresh();
    expect(useTabsStore.getState().activeTabId).toBe('marketplace');
    expect(marketplaceAt()).toBe('/marketplace/plans');
  });

  it('keeps an active Overview tab on Overview when old per-page tabs are open too', async () => {
    localStorage.setItem(TABS_KEY, JSON.stringify({
      tabs: [{ id: 'marketplace', label: 'NS Marketplace' }, { id: 'marketplace-plans', label: 'Plans' }],
      activeTabId: 'marketplace',
    }));
    const { useTabsStore, marketplaceAt } = await loadFresh();
    expect(useTabsStore.getState().tabs.map((t) => t.id)).toEqual(['dashboard', 'marketplace']);
    expect(useTabsStore.getState().activeTabId).toBe('marketplace');
    expect(marketplaceAt()).toBe('/marketplace');
  });

  it('lets only records the decoder accepts choose the page', async () => {
    localStorage.setItem(TABS_KEY, JSON.stringify({
      // No label: the decoder rejects it, so it can't pick Operate.
      tabs: [{ id: 'marketplace-operate' }, { id: 'marketplace-plans', label: 'Plans' }],
      activeTabId: 'marketplace-operate',
    }));
    const { useTabsStore, marketplaceAt } = await loadFresh();
    expect(useTabsStore.getState().tabs.map((t) => t.id)).toEqual(['dashboard', 'marketplace']);
    expect(useTabsStore.getState().activeTabId).toBe('dashboard');
    expect(marketplaceAt()).toBe('/marketplace/plans');
  });

  it('migrates once: a page chosen after the migration survives the next start', async () => {
    localStorage.setItem(TABS_KEY, JSON.stringify({ tabs: [{ id: 'marketplace-plans', label: 'Plans' }], activeTabId: 'marketplace-plans' }));
    const first = await loadFresh();
    expect(first.marketplaceAt()).toBe('/marketplace/plans');
    // The migrated workspace replaced the old one in storage.
    expect(JSON.parse(localStorage.getItem(TABS_KEY)!)).toMatchObject({ tabs: [{ id: 'marketplace' }], activeTabId: 'marketplace' });
    // Going to Access saves its address; no tab action follows.
    first.useTabsStore.getState().rememberLocation('marketplace', '/marketplace/access');
    expect(saved().locations).toEqual({ marketplace: '/marketplace/access' });
    const second = await loadFresh();
    expect(second.useTabsStore.getState().activeTabId).toBe('marketplace');
    expect(second.marketplaceAt()).toBe('/marketplace/access');
  });

  it('reads and writes only the storage it is given', async () => {
    const { restoreWorkspace } = await import('../src/ui/stores/tabsWorkspace.js');
    const own = new Map<string, string>([[TABS_KEY, JSON.stringify({ tabs: [{ id: 'marketplace-access', label: 'Access' }], activeTabId: 'marketplace-access' })]]);
    const storage = { getItem: (k: string) => own.get(k) ?? null, setItem: (k: string, v: string) => { own.set(k, v); } };
    localStorage.removeItem(TABS_KEY);
    const before = JSON.stringify({ ...localStorage });
    const restored = restoreWorkspace(storage);
    expect(restored.activeTabId).toBe('marketplace');
    expect(JSON.parse(own.get(TABS_KEY)!)).toMatchObject({ tabs: [{ id: 'marketplace' }], activeTabId: 'marketplace', locations: { marketplace: '/marketplace/access' } });
    expect([...own.keys()]).toEqual([TABS_KEY]);
    expect(JSON.stringify({ ...localStorage })).toBe(before);
  });

  it('keeps the old snapshot whole when saving the migrated one fails, and migrates it again next time', async () => {
    const { restoreWorkspace } = await import('../src/ui/stores/tabsWorkspace.js');
    const old = JSON.stringify({ tabs: [{ id: 'marketplace-plans', label: 'Plans' }], activeTabId: 'marketplace-plans' });
    const full = { getItem: () => old, setItem: () => { throw new Error('full'); } };
    const first = restoreWorkspace(full);
    expect(first).toMatchObject({ activeTabId: 'marketplace', locations: { marketplace: '/marketplace/plans' } });
    expect(restoreWorkspace(full)).toEqual(first);
  });
});
