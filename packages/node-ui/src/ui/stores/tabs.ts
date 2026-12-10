import { create } from 'zustand';
import { MARKETPLACE_TAB, MARKETPLACE_TABS, marketplacePageOfLegacyTabId, type MarketplacePage } from '../marketplace/tabs.js';
import { saveTabLocations } from '../lib/tabLocations.js';

/**
 * Centre tabs — the things you're working on (DESIGN.md, Navigation).
 *
 * Behaves like browser tabs:
 *  - persisted in this browser (open tabs, order, active, recently closed),
 *    so a refresh restores the workspace;
 *  - every tab has a web address (see hooks/useShellRouting + lib/tab-routes);
 *  - reorderable (drag, Ctrl+Shift+←/→); Dashboard is pinned first;
 *  - close, close others, close to the right, and reopen from "recently closed".
 * New tabs open next to the active one.
 */
export interface CenterTab {
  id: string;
  label: string;
  closable: boolean;
  icon?: string;
}

interface TabsState {
  tabs: CenterTab[];
  activeTabId: string;
  /** Most recent first; capped. */
  recentlyClosed: CenterTab[];

  openTab: (tab: CenterTab) => void;
  closeTab: (id: string) => void;
  setActiveTab: (id: string) => void;
  /** Move tab `id` to index `toIndex` (the pinned dashboard stays first). */
  moveTab: (id: string, toIndex: number) => void;
  closeOtherTabs: (id: string) => void;
  closeTabsToRight: (id: string) => void;
  reopenTab: (id?: string) => void;
  renameTab: (id: string, label: string) => void;
}

export const DASHBOARD_TAB: CenterTab = { id: 'dashboard', label: 'Dashboard', closable: false };
export const TABS_STORAGE_KEY = 'dkg-tabs-v1';
const RECENT_LIMIT = 10;

interface Persisted { tabs: CenterTab[]; activeTabId: string; recentlyClosed: CenterTab[] }

/** A saved workspace, and the marketplace page its old per-page tabs pointed at, if it had any. */
/** A restored workspace, and the tab addresses its migration found (lib/tabLocations saves them). */
interface Restored extends Persisted { locations: Record<string, string> }

/** Saved tabs for places that no longer exist. */
const RETIRED_TAB_IDS = new Set(['agent-hub']);

/**
 * The one decoder for a saved tab record (open and recently closed alike).
 * Builds a complete `CenterTab` from what was stored: a non-empty string id
 * and a string label are required; `icon` is kept only when it is a string;
 * every restored tab is closable (the pinned Dashboard is never stored).
 * Anything else, including the Dashboard's id, is rejected.
 */
export function decodePersistedTab(value: unknown): CenterTab | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const { id, label, icon } = value as Record<string, unknown>;
  if (typeof id !== 'string' || id === '' || id === DASHBOARD_TAB.id || RETIRED_TAB_IDS.has(id) || typeof label !== 'string') return null;
  return { id, label, closable: true, ...(typeof icon === 'string' && icon !== '' ? { icon } : {}) };
}

/** Decode a saved list: valid records in order, each id once, ids in `seen` skipped (and added). */
function decodeTabList(value: unknown, seen: Set<string>, limit = Infinity): CenterTab[] {
  const out: CenterTab[] = [];
  for (const item of Array.isArray(value) ? value : []) {
    if (out.length >= limit) break;
    const tab = decodePersistedTab(item);
    if (!tab || seen.has(tab.id)) continue;
    seen.add(tab.id);
    out.push(tab);
  }
  return out;
}

/** The valid records of a saved list, in order (duplicates kept: the generic decoder drops them). */
const validTabs = (value: unknown): CenterTab[] => (Array.isArray(value) ? value : [])
  .map(decodePersistedTab).filter((tab): tab is CenterTab => tab !== null);

/**
 * The one migration of a workspace saved before the NS Marketplace pages shared one tab. Old
 * per-page tabs (open and recently closed) become the one marketplace tab, which the generic
 * decoder then keeps once, in the place of the first. Only records the decoder accepts count.
 * The tab's address is the page of the active marketplace tab (the one tab's own id was
 * Overview's), else of the first open one, else of the most recently closed one. A workspace with
 * no old tab is returned as it is, with no address, so an address saved since then stands.
 */
export function migrateMarketplaceTabs(record: Record<string, unknown>): { record: Record<string, unknown>; locations: Record<string, string> } {
  const open = validTabs(record.tabs);
  const closed = validTabs(record.recentlyClosed);
  if (![...open, ...closed].some((t) => marketplacePageOfLegacyTabId(t.id))) return { record, locations: {} };
  const pageOf = (id: string): MarketplacePage | null => (id === MARKETPLACE_TAB.id ? 'overview' : marketplacePageOfLegacyTabId(id));
  const savedActive = typeof record.activeTabId === 'string' && open.some((t) => t.id === record.activeTabId) ? record.activeTabId : '';
  const firstPage = (tabs: CenterTab[]) => tabs.map((t) => pageOf(t.id)).find((p): p is MarketplacePage => p !== null) ?? null;
  const page = pageOf(savedActive) ?? firstPage(open) ?? firstPage(closed) ?? 'overview';
  const one = (t: CenterTab): CenterTab => (pageOf(t.id) ? { ...MARKETPLACE_TAB, closable: true } : t);
  return {
    record: { tabs: open.map(one), activeTabId: pageOf(savedActive) ? MARKETPLACE_TAB.id : record.activeTabId, recentlyClosed: closed.map(one) },
    locations: { [MARKETPLACE_TAB.id]: MARKETPLACE_TABS[page].path },
  };
}

/** Read the saved workspace, migrated (migrateMarketplaceTabs); always returns a valid state with the dashboard first. */
export function loadPersistedTabs(storage: Pick<Storage, 'getItem'> | null = safeStorage()): Restored {
  const fallback: Restored = { tabs: [DASHBOARD_TAB], activeTabId: 'dashboard', recentlyClosed: [], locations: {} };
  if (!storage) return fallback;
  try {
    const raw = storage.getItem(TABS_STORAGE_KEY);
    if (!raw) return fallback;
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null) return fallback;
    const { record, locations } = migrateMarketplaceTabs(parsed as Record<string, unknown>);
    const seen = new Set<string>([DASHBOARD_TAB.id]);
    const tabs = [DASHBOARD_TAB, ...decodeTabList(record.tabs, seen)];
    const active = record.activeTabId;
    const activeTabId = typeof active === 'string' && tabs.some((t) => t.id === active) ? active : DASHBOARD_TAB.id;
    // A recently closed tab that is open again (or listed twice) is dropped.
    const recentlyClosed = decodeTabList(record.recentlyClosed, seen, RECENT_LIMIT);
    return { tabs, activeTabId, recentlyClosed, locations };
  } catch {
    return fallback;
  }
}

function safeStorage(): Storage | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null;
  } catch {
    return null;
  }
}

function persist(state: Persisted, storage: Pick<Storage, 'setItem'> | null = safeStorage()): void {
  if (!storage) return;
  try {
    storage.setItem(TABS_STORAGE_KEY, JSON.stringify({
      tabs: state.tabs.filter((t) => t.id !== 'dashboard'),
      activeTabId: state.activeTabId,
      recentlyClosed: state.recentlyClosed,
    }));
  } catch {
    // Storage full or blocked: the workspace just won't survive a refresh.
  }
}

function remember(recent: CenterTab[], closed: CenterTab[]): CenterTab[] {
  const ids = new Set(closed.map((t) => t.id));
  return [...closed, ...recent.filter((t) => !ids.has(t.id))].slice(0, RECENT_LIMIT);
}

/**
 * Restore the saved workspace from one storage, which also takes the migration's writes. When it
 * held old per-page marketplace tabs, the one tab's address is saved (lib/tabLocations) and the
 * migrated workspace is saved over the old one, so the migration happens once: a page chosen
 * later isn't overwritten at the next start.
 */
export function restoreWorkspace(storage: Pick<Storage, 'getItem' | 'setItem'> | null = safeStorage()): Persisted {
  const { locations, ...restored } = loadPersistedTabs(storage);
  if (Object.keys(locations).length > 0) {
    saveTabLocations(locations, storage);
    persist(restored, storage);
  }
  return restored;
}

const initial = restoreWorkspace();

export const useTabsStore = create<TabsState>((set, get) => ({
  tabs: initial.tabs,
  activeTabId: initial.activeTabId,
  recentlyClosed: initial.recentlyClosed,

  openTab: (tab) => {
    const { tabs, activeTabId, recentlyClosed } = get();
    const existing = tabs.find((t) => t.id === tab.id);
    if (existing) {
      // Re-opening refreshes the label (e.g. a graph's name arrives after a deep link).
      const next = tab.label && tab.label !== existing.label
        ? tabs.map((t) => (t.id === tab.id ? { ...t, label: tab.label } : t))
        : tabs;
      set({ tabs: next, activeTabId: tab.id });
      return;
    }
    // New tabs open right after the active one.
    const at = Math.max(1, tabs.findIndex((t) => t.id === activeTabId) + 1);
    const next = [...tabs.slice(0, at), tab, ...tabs.slice(at)];
    set({
      tabs: next,
      activeTabId: tab.id,
      recentlyClosed: recentlyClosed.filter((t) => t.id !== tab.id),
    });
  },

  closeTab: (id) => {
    const { tabs, activeTabId, recentlyClosed } = get();
    const target = tabs.find((t) => t.id === id);
    if (!target || !target.closable) return;
    const index = tabs.findIndex((t) => t.id === id);
    const filtered = tabs.filter((t) => t.id !== id);
    if (filtered.length === 0) return;
    const newActive = activeTabId === id
      ? filtered[Math.max(0, index - 1)]?.id ?? filtered[0].id
      : activeTabId;
    set({ tabs: filtered, activeTabId: newActive, recentlyClosed: remember(recentlyClosed, [target]) });
  },

  setActiveTab: (id) => {
    if (get().tabs.some((t) => t.id === id)) set({ activeTabId: id });
  },

  moveTab: (id, toIndex) => {
    const { tabs } = get();
    const from = tabs.findIndex((t) => t.id === id);
    if (from <= 0 || !tabs[from].closable) return;
    const to = Math.max(1, Math.min(tabs.length - 1, toIndex));
    if (to === from) return;
    const next = [...tabs];
    const [moved] = next.splice(from, 1);
    next.splice(to, 0, moved);
    set({ tabs: next });
  },

  closeOtherTabs: (id) => {
    const { tabs, recentlyClosed } = get();
    const closing = tabs.filter((t) => t.id !== id && t.closable);
    if (closing.length === 0) return;
    const keep = tabs.filter((t) => t.id === id || !t.closable);
    set({
      tabs: keep,
      activeTabId: keep.some((t) => t.id === id) ? id : keep[0].id,
      recentlyClosed: remember(recentlyClosed, [...closing].reverse()),
    });
  },

  closeTabsToRight: (id) => {
    const { tabs, activeTabId, recentlyClosed } = get();
    const index = tabs.findIndex((t) => t.id === id);
    if (index < 0) return;
    const closing = tabs.slice(index + 1).filter((t) => t.closable);
    if (closing.length === 0) return;
    const keep = tabs.filter((t, i) => i <= index || !t.closable);
    set({
      tabs: keep,
      activeTabId: keep.some((t) => t.id === activeTabId) ? activeTabId : id,
      recentlyClosed: remember(recentlyClosed, [...closing].reverse()),
    });
  },

  reopenTab: (id) => {
    const { recentlyClosed } = get();
    const tab = id ? recentlyClosed.find((t) => t.id === id) : recentlyClosed[0];
    if (!tab) return;
    get().openTab(tab);
  },

  renameTab: (id, label) => {
    const { tabs } = get();
    if (!label || !tabs.some((t) => t.id === id && t.label !== label)) return;
    set({ tabs: tabs.map((t) => (t.id === id ? { ...t, label } : t)) });
  },
}));

useTabsStore.subscribe((s) => persist({ tabs: s.tabs, activeTabId: s.activeTabId, recentlyClosed: s.recentlyClosed }));
