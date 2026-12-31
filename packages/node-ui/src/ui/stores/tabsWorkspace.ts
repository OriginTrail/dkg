/**
 * The saved tab workspace: what is kept in this browser, how it is read back (decode, migrate,
 * normalize) and how it is written. The live tabs, and everything done to them, are in tabs.ts.
 */
import { MARKETPLACE_TAB, MARKETPLACE_PAGES, type MarketplacePage } from '../marketplace/tabs.js';

/** A centre tab, as it is open and as it is saved. */
export interface CenterTab {
  id: string;
  label: string;
  closable: boolean;
  icon?: string;
}

export const DASHBOARD_TAB: CenterTab = { id: 'dashboard', label: 'Dashboard', closable: false };
export const TABS_STORAGE_KEY = 'dkg-tabs-v1';
/** How many recently closed tabs are kept. */
export const RECENT_LIMIT = 10;

/** The saved workspace: one snapshot, tab addresses included. */
export interface Workspace { tabs: CenterTab[]; activeTabId: string; recentlyClosed: CenterTab[]; locations: Record<string, string> }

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
function normalizeWorkspace(workspace: DecodedWorkspace): Workspace {
  const seen = new Set<string>([DASHBOARD_TAB.id]);
  const tabs = [DASHBOARD_TAB, ...uniqueTabs(workspace.tabs, seen)];
  const active = workspace.activeTabId;
  const activeTabId = active !== null && tabs.some((t) => t.id === active) ? active : DASHBOARD_TAB.id;
  // A recently closed tab that is open again (or listed twice) is dropped.
  const recentlyClosed = uniqueTabs(workspace.recentlyClosed, seen, RECENT_LIMIT);
  return { tabs, activeTabId, recentlyClosed, locations: workspace.locations };
}

/** Read the saved workspace: decoded once, migrated (migrateMarketplaceTabs), then normalized; always valid, with the dashboard first. */
export function loadPersistedTabs(storage: Pick<Storage, 'getItem'> | null = safeStorage()): Workspace {
  const fallback: Workspace = { tabs: [DASHBOARD_TAB], activeTabId: 'dashboard', recentlyClosed: [], locations: {} };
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

/** Save the workspace in one write. The dashboard is always there, so it is never stored. */
export function saveWorkspace(state: Workspace, storage: Pick<Storage, 'setItem'> | null = safeStorage()): void {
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

/**
 * Restore the saved workspace from one storage and save the restored snapshot back to it in one
 * write. A migrated workspace is then stored migrated, so the migration happens once and a page
 * chosen later isn't overwritten at the next start; if the write fails, the old snapshot stays
 * whole and is migrated again next time.
 */
export function restoreWorkspace(storage: Pick<Storage, 'getItem' | 'setItem'> | null = safeStorage()): Workspace {
  const restored = loadPersistedTabs(storage);
  saveWorkspace(restored, storage);
  return restored;
}
