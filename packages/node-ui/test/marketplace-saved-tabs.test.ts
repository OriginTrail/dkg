// @vitest-environment happy-dom
//
// A workspace saved before the NS Marketplace pages shared one centre tab:
// the tab store, loaded fresh as on a reload, turns the old per-page tabs
// into the one tab and keeps their page for it to open on.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const TABS_KEY = 'dkg-tabs-v1';
const PAGE_KEY = 'dkg-marketplace-page';

async function loadFresh() {
  vi.resetModules();
  const tabs = await import('../src/ui/stores/tabs.js');
  const marketplace = await import('../src/ui/marketplace/tabs.js');
  return { useTabsStore: tabs.useTabsStore, loadMarketplacePage: marketplace.loadMarketplacePage };
}

describe('restoring old per-page marketplace tabs', () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => localStorage.clear());

  it('opens one marketplace tab on the active old tab\'s page', async () => {
    localStorage.setItem(TABS_KEY, JSON.stringify({
      tabs: [{ id: 'marketplace-plans', label: 'Plans' }, { id: 'settings', label: 'Settings' }, { id: 'marketplace-operate', label: 'Operate' }],
      activeTabId: 'marketplace-operate',
      recentlyClosed: [{ id: 'marketplace-access', label: 'Access' }],
    }));
    const { useTabsStore, loadMarketplacePage } = await loadFresh();
    const state = useTabsStore.getState();
    expect(state.tabs.map((t) => t.id)).toEqual(['dashboard', 'marketplace', 'settings']);
    expect(state.tabs[1].label).toBe('NS Marketplace');
    expect(state.activeTabId).toBe('marketplace');
    expect(state.recentlyClosed).toEqual([]);
    expect(localStorage.getItem(PAGE_KEY)).toBe('operate');
    expect(loadMarketplacePage()).toBe('operate');
  });

  it('takes the first open old tab\'s page when another tab was active', async () => {
    localStorage.setItem(TABS_KEY, JSON.stringify({ tabs: [{ id: 'settings', label: 'Settings' }, { id: 'marketplace-access', label: 'Access' }], activeTabId: 'settings' }));
    const { useTabsStore, loadMarketplacePage } = await loadFresh();
    expect(useTabsStore.getState().activeTabId).toBe('settings');
    expect(loadMarketplacePage()).toBe('access');
  });

  it('keeps a recently closed old tab as the one tab, to reopen on its page', async () => {
    localStorage.setItem(TABS_KEY, JSON.stringify({ tabs: [], activeTabId: 'dashboard', recentlyClosed: [{ id: 'marketplace-plans', label: 'Plans' }] }));
    const { useTabsStore, loadMarketplacePage } = await loadFresh();
    expect(useTabsStore.getState().recentlyClosed).toEqual([{ id: 'marketplace', label: 'NS Marketplace', closable: true }]);
    expect(loadMarketplacePage()).toBe('plans');
  });

  it('opens on the page saved by the new tab when there are no old tabs', async () => {
    localStorage.setItem(TABS_KEY, JSON.stringify({ tabs: [{ id: 'marketplace', label: 'NS Marketplace' }], activeTabId: 'marketplace' }));
    localStorage.setItem(PAGE_KEY, 'plans');
    const { useTabsStore, loadMarketplacePage } = await loadFresh();
    expect(useTabsStore.getState().activeTabId).toBe('marketplace');
    expect(loadMarketplacePage()).toBe('plans');
  });

  it('keeps an active Overview tab on Overview when old per-page tabs are open too', async () => {
    localStorage.setItem(TABS_KEY, JSON.stringify({
      tabs: [{ id: 'marketplace', label: 'NS Marketplace' }, { id: 'marketplace-plans', label: 'Plans' }],
      activeTabId: 'marketplace',
    }));
    const { useTabsStore, loadMarketplacePage } = await loadFresh();
    expect(useTabsStore.getState().tabs.map((t) => t.id)).toEqual(['dashboard', 'marketplace']);
    expect(useTabsStore.getState().activeTabId).toBe('marketplace');
    expect(loadMarketplacePage()).toBe('overview');
  });

  it('lets only records the decoder accepts choose the page', async () => {
    localStorage.setItem(TABS_KEY, JSON.stringify({
      // No label: the decoder rejects it, so it can't pick Operate.
      tabs: [{ id: 'marketplace-operate' }, { id: 'marketplace-plans', label: 'Plans' }],
      activeTabId: 'marketplace-operate',
    }));
    const { useTabsStore, loadMarketplacePage } = await loadFresh();
    expect(useTabsStore.getState().tabs.map((t) => t.id)).toEqual(['dashboard', 'marketplace']);
    expect(useTabsStore.getState().activeTabId).toBe('dashboard');
    expect(loadMarketplacePage()).toBe('plans');
  });

  it('migrates once: a page chosen after the migration survives the next start', async () => {
    localStorage.setItem(TABS_KEY, JSON.stringify({ tabs: [{ id: 'marketplace-plans', label: 'Plans' }], activeTabId: 'marketplace-plans' }));
    const first = await loadFresh();
    expect(first.loadMarketplacePage()).toBe('plans');
    // The migrated workspace replaced the old one in storage.
    expect(JSON.parse(localStorage.getItem(TABS_KEY)!)).toMatchObject({ tabs: [{ id: 'marketplace' }], activeTabId: 'marketplace' });
    // Going to Access saves its page; no tab action follows.
    localStorage.setItem(PAGE_KEY, 'access');
    const second = await loadFresh();
    expect(second.useTabsStore.getState().activeTabId).toBe('marketplace');
    expect(second.loadMarketplacePage()).toBe('access');
  });
});
