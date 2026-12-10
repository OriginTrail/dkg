/**
 * Where each centre tab was last: its full address (path and query string). Switching back to a
 * tab returns there. This module is the one owner of remembered locations and of what survives
 * a reload: the tabs in SAVED_TAB_LOCATIONS keep their address in the browser, so they reopen
 * where they were; the others are remembered only while the app runs.
 */
import { pathToTab, tabIdToPath } from './tab-routes.js';
import { MARKETPLACE_TAB } from '../marketplace/tabs.js';

export const TAB_LOCATIONS_KEY = 'dkg-tab-locations';
/** Tabs whose address is saved for a reload: the marketplace tab reopens on its page. */
const SAVED_TAB_LOCATIONS: ReadonlySet<string> = new Set([MARKETPLACE_TAB.id]);

type Storage = Pick<globalThis.Storage, 'getItem' | 'setItem'>;

function safeStorage(): Storage | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null;
  } catch {
    return null;
  }
}

/** An address belongs to a tab only when it routes to that tab. */
const isLocationOf = (id: string, location: unknown): location is string =>
  typeof location === 'string' && pathToTab(location.split('?')[0])?.id === id;

function readSaved(storage: Pick<Storage, 'getItem'> | null): Record<string, string> {
  try {
    const parsed: unknown = JSON.parse(storage?.getItem(TAB_LOCATIONS_KEY) ?? '{}');
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    return Object.fromEntries(Object.entries(parsed).filter(([id, at]) => SAVED_TAB_LOCATIONS.has(id) && isLocationOf(id, at)));
  } catch {
    return {};
  }
}

/** Save tabs' addresses for a reload; tabs outside SAVED_TAB_LOCATIONS are skipped. */
export function saveTabLocations(locations: Record<string, string>, storage: Storage | null = safeStorage()): void {
  const kept = Object.entries(locations).filter(([id]) => SAVED_TAB_LOCATIONS.has(id));
  if (!storage || kept.length === 0) return;
  try {
    storage.setItem(TAB_LOCATIONS_KEY, JSON.stringify({ ...readSaved(storage), ...Object.fromEntries(kept) }));
  } catch {
    // Storage full or blocked: the tab reopens on its own address after a reload.
  }
}

/** Where a tab opens: where it was last (this run, else as saved), else its own address. */
export function tabLocation(id: string, remembered?: ReadonlyMap<string, string>, storage: Pick<Storage, 'getItem'> | null = safeStorage()): string {
  return remembered?.get(id) ?? readSaved(storage)[id] ?? tabIdToPath(id);
}

/** The locations of one running shell: remember each tab's address as the address changes. */
export interface TabLocations {
  remember(location: string): void;
  of(id: string): string;
}

export function createTabLocations(storage: Storage | null = safeStorage()): TabLocations {
  const remembered = new Map<string, string>();
  return {
    remember(location) {
      const route = pathToTab(location.split('?')[0]);
      if (!route) return;
      remembered.set(route.id, location);
      saveTabLocations({ [route.id]: location }, storage);
    },
    of: (id) => tabLocation(id, remembered, storage),
  };
}
