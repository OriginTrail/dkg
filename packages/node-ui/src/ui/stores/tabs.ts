import { create } from 'zustand';
import { MARKETPLACE_TAB, MARKETPLACE_PAGES, type MarketplacePage } from '../marketplace/tabs.js';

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
  /**
   * Tab id → where the tab was last (path and query string), the one record of it. Only the tabs
   * in SAVED_LOCATION_TABS keep theirs across a reload; the rest last while the app runs.
   */
  locations: Record<string, string>;
  rememberLocation: (id: string, location: string) => void;
}

export const DASHBOARD_TAB: CenterTab = { id: 'dashboard', label: 'Dashboard', closable: false };
export const TABS_STORAGE_KEY = 'dkg-tabs-v1';
const RECENT_LIMIT = 10;

/** The saved workspace: one snapshot, tab addresses included. */
interface Persisted { tabs: CenterTab[]; activeTabId: string; recentlyClosed: CenterTab[]; locations: Record<string, string> }

/**
 * Old per-page marketplace tab ids and the page each stood for. Before one tab, each page had its
 * own; a workspace saved then can still hold them. Only the migration below reads this.
 */
const LEGACY_MARKETPLACE_TABS: Readonly<Record<string, MarketplacePage>> = {
  'marketplace-browse': 'browse',
  'marketplace-plans': 'plans',
  'marketplace-access': 'access',
  'marketplace-operate': 'operate',
};
const legacyPage = (id: string): MarketplacePage | null => (Object.hasOwn(LEGACY_MARKETPLACE_TABS, id) ? LEGACY_MARKETPLACE_TABS[id] : null);

/** Tabs whose last address is saved for a reload: the marketplace tab reopens on its page. */
const SAVED_LOCATION_TABS: ReadonlySet<string> = new Set([MARKETPLACE_TAB.id]);
/** The locations that cross the persistence boundary, either way. */
const savedLocations = (locations: Record<string, string>): Record<string, string> =>
  Object.fromEntries(Object.entries(locations).filter(([id]) => SAVED_LOCATION_TABS.has(id)));

const decodeLocations = (value: unknown): Record<string, string> => (value && typeof value === 'object' && !Array.isArray(value)
  ? savedLocations(Object.fromEntries(Object.entries(value).filter((e): e is [string, string] => typeof e[1] === 'string')))
  : {});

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

/** A saved workspace, decoded once: typed, with valid records in order and duplicates kept. */
interface DecodedWorkspace { tabs: CenterTab[]; activeTabId: string | null; recentlyClosed: CenterTab[]; locations: Record<string, string> }

const validTabs = (value: unknown): CenterTab[] => (Array.isArray(value) ? value : [])
  .map(decodePersistedTab).filter((tab): tab is CenterTab => tab !== null);

function decodeWorkspace(record: Record<string, unknown>): DecodedWorkspace {
  return {
    tabs: validTabs(record.tabs),
    activeTabId: typeof record.activeTabId === 'string' ? record.activeTabId : null,
    recentlyClosed: validTabs(record.recentlyClosed),
    locations: decodeLocations(record.locations),
  };
}

/**
 * The one migration of a workspace saved before the NS Marketplace pages shared one tab, run on
 * the decoded workspace, before duplicates are dropped. Old per-page tabs (open and recently
 * closed) become the one marketplace tab, which normalizing then keeps once, in the place of the
 * first. Records the decoder rejected are already gone, so they can't count. The tab's saved
 * address is the page of the active marketplace tab (the one tab's own id was Overview's), else
 * of the first open one, else of the most recently closed one. A workspace with no old tab is
 * returned as it is, so an address saved since then stands.
 */
function migrateMarketplaceTabs(workspace: DecodedWorkspace): DecodedWorkspace {
  const { tabs: open, recentlyClosed: closed, activeTabId } = workspace;
  if (![...open, ...closed].some((t) => legacyPage(t.id))) return workspace;
  const pageOf = (id: string | null): MarketplacePage | null => (id === MARKETPLACE_TAB.id ? 'overview' : id === null ? null : legacyPage(id));
  const activePage = open.some((t) => t.id === activeTabId) ? pageOf(activeTabId) : null;
  const firstPage = (tabs: CenterTab[]) => tabs.map((t) => pageOf(t.id)).find((p): p is MarketplacePage => p !== null) ?? null;
  const page = activePage ?? firstPage(open) ?? firstPage(closed) ?? 'overview';
  const one = (t: CenterTab): CenterTab => (pageOf(t.id) ? { ...MARKETPLACE_TAB, closable: true } : t);
  return {
    tabs: open.map(one),
    activeTabId: activePage ? MARKETPLACE_TAB.id : activeTabId,
    recentlyClosed: closed.map(one),
    locations: { ...workspace.locations, [MARKETPLACE_TAB.id]: MARKETPLACE_PAGES[page].path },
  };
}

/** Each id once, in order; ids in `seen` are skipped (and added), and at most `limit` kept. */
function uniqueTabs(tabs: CenterTab[], seen: Set<string>, limit = Infinity): CenterTab[] {
  const out: CenterTab[] = [];
  for (const tab of tabs) {
    if (out.length >= limit) break;
    if (seen.has(tab.id)) continue;
    seen.add(tab.id);
    out.push(tab);
  }
  return out;
}

/** Normalize once: the dashboard first, each tab once, a valid active tab, the recently closed capped. */
function normalizeWorkspace(workspace: DecodedWorkspace): Persisted {
  const seen = new Set<string>([DASHBOARD_TAB.id]);
  const tabs = [DASHBOARD_TAB, ...uniqueTabs(workspace.tabs, seen)];
  const active = workspace.activeTabId;
  const activeTabId = active !== null && tabs.some((t) => t.id === active) ? active : DASHBOARD_TAB.id;
  // A recently closed tab that is open again (or listed twice) is dropped.
  const recentlyClosed = uniqueTabs(workspace.recentlyClosed, seen, RECENT_LIMIT);
  return { tabs, activeTabId, recentlyClosed, locations: workspace.locations };
}

/** Read the saved workspace: decoded once, migrated (migrateMarketplaceTabs), then normalized; always valid, with the dashboard first. */
export function loadPersistedTabs(storage: Pick<Storage, 'getItem'> | null = safeStorage()): Persisted {
  const fallback: Persisted = { tabs: [DASHBOARD_TAB], activeTabId: 'dashboard', recentlyClosed: [], locations: {} };
  if (!storage) return fallback;
  try {
    const raw = storage.getItem(TABS_STORAGE_KEY);
    if (!raw) return fallback;
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null) return fallback;
    return normalizeWorkspace(migrateMarketplaceTabs(decodeWorkspace(parsed as Record<string, unknown>)));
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
      locations: savedLocations(state.locations),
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
 * Restore the saved workspace from one storage and save the restored snapshot back to it in one
 * write. A migrated workspace is then stored migrated, so the migration happens once and a page
 * chosen later isn't overwritten at the next start; if the write fails, the old snapshot stays
 * whole and is migrated again next time.
 */
export function restoreWorkspace(storage: Pick<Storage, 'getItem' | 'setItem'> | null = safeStorage()): Persisted {
  const restored = loadPersistedTabs(storage);
  persist(restored, storage);
  return restored;
}

const initial = restoreWorkspace();

export const useTabsStore = create<TabsState>((set, get) => ({
  tabs: initial.tabs,
  activeTabId: initial.activeTabId,
  recentlyClosed: initial.recentlyClosed,
  locations: initial.locations,

  rememberLocation: (id, location) => {
    if (get().locations[id] === location) return;
    set({ locations: { ...get().locations, [id]: location } });
  },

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

useTabsStore.subscribe((s) => persist({ tabs: s.tabs, activeTabId: s.activeTabId, recentlyClosed: s.recentlyClosed, locations: s.locations }));
