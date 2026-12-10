/**
 * Where each centre tab was last: its full address (path and query string). Switching back to a
 * tab returns there. This module is the one owner of remembered locations and of what survives
 * a reload: the tabs in SAVED_TAB_LOCATIONS keep their address in the saved workspace snapshot
 * (stores/tabs), so they reopen where they were; the others are remembered only while the app runs.
 */
import { pathToTab, tabIdToPath } from './tab-routes.js';
import { MARKETPLACE_TAB } from '../marketplace/tabs.js';
import { useTabsStore } from '../stores/tabs.js';

/** Tabs whose address is saved for a reload: the marketplace tab reopens on its page. */
const SAVED_TAB_LOCATIONS: ReadonlySet<string> = new Set([MARKETPLACE_TAB.id]);

/** An address belongs to a tab only when it routes to that tab. */
const isLocationOf = (id: string, location: string | undefined): location is string =>
  location !== undefined && pathToTab(location.split('?')[0])?.id === id;

/** Where a tab opens: where it was last (this run, else as saved), else its own address. */
export function tabLocation(id: string, remembered?: ReadonlyMap<string, string>): string {
  const saved = SAVED_TAB_LOCATIONS.has(id) ? useTabsStore.getState().locations[id] : undefined;
  return remembered?.get(id) ?? (isLocationOf(id, saved) ? saved : undefined) ?? tabIdToPath(id);
}

/** The locations of one running shell: remember each tab's address as the address changes. */
export interface TabLocations {
  remember(location: string): void;
  of(id: string): string;
}

export function createTabLocations(): TabLocations {
  const remembered = new Map<string, string>();
  return {
    remember(location) {
      const route = pathToTab(location.split('?')[0]);
      if (!route) return;
      remembered.set(route.id, location);
      if (SAVED_TAB_LOCATIONS.has(route.id)) useTabsStore.getState().rememberLocation(route.id, location);
    },
    of: (id) => tabLocation(id, remembered),
  };
}
