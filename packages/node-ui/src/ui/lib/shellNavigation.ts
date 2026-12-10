/**
 * Choosing a tab from the shell's own controls: the tab bar and the sidebar.
 *
 * Going to another tab changes the address, and the shell routing
 * (useShellRouting) shows the page on every address change. Choosing the tab
 * that's already open leaves the address as it is, so that one case shows the
 * page here. Nothing else in the shell reveals the centre.
 */
import { useLayoutStore } from '../stores/layout.js';
import { useTabsStore, type CenterTab } from '../stores/tabs.js';
import { MARKETPLACE_TAB, MARKETPLACE_TABS, type MarketplacePage } from '../marketplace/tabs.js';

/** Going to an address; the shell routing sets it while it's mounted. */
let goToAddress: ((path: string) => void) | null = null;

/** The shell routing registers how to go to an address, and clears it when it unmounts. */
export function setShellNavigator(go: ((path: string) => void) | null): void {
  goToAddress = go;
}

/**
 * Show a marketplace page: go to its address, and the address opens the one
 * marketplace tab on that page. Without the shell (a view on its own) it opens the tab.
 */
export function openMarketplacePage(page: MarketplacePage): void {
  if (goToAddress) goToAddress(MARKETPLACE_TABS[page].path);
  else chooseTab({ ...MARKETPLACE_TAB, closable: true });
}

/** Open a tab, or show it again when it's the one already open. */
export function chooseTab(tab: CenterTab): void {
  const tabs = useTabsStore.getState();
  if (tabs.activeTabId === tab.id) useLayoutStore.getState().revealCentre();
  tabs.openTab(tab);
}

/** Switch to an open tab, or show it again when it's the active one. */
export function chooseOpenTab(id: string): void {
  const tabs = useTabsStore.getState();
  if (tabs.activeTabId === id) useLayoutStore.getState().revealCentre();
  tabs.setActiveTab(id);
}
