/**
 * Where each centre tab was last: its full address (path and query string), so switching back to
 * a tab returns there. The one record is the tabs store's `locations`; the store decides which
 * entries survive a reload (the marketplace tab's). This module reads and writes that record by
 * address.
 */
import { pathToTab, tabIdToPath } from './tab-routes.js';
import { useTabsStore } from '../stores/tabs.js';

/** Remember an address as where its tab was last; an address that isn't a tab is ignored. */
export function rememberLocation(location: string): void {
  const route = pathToTab(location.split('?')[0]);
  if (route) useTabsStore.getState().rememberLocation(route.id, location);
}

/** Where a tab opens: where it was last, when that address still opens the tab, else its own address. */
export function tabLocation(id: string): string {
  const last = useTabsStore.getState().locations[id];
  return last !== undefined && pathToTab(last.split('?')[0])?.id === id ? last : tabIdToPath(id);
}
