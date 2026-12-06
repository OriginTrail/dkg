// The marketplace section's centre tabs and their deep-link paths: an
// overview, the pages of a node that buys (Browse, My plan, Access keys) and
// those of a node that sells (My services, Earnings).

export const MARKETPLACE_TABS = {
  overview: { id: 'marketplace-overview', label: 'NS Marketplace', path: '/marketplace/overview' },
  browse: { id: 'marketplace', label: 'Browse', path: '/marketplace' },
  plans: { id: 'marketplace-plans', label: 'My plan', path: '/marketplace/plans' },
  access: { id: 'marketplace-access', label: 'Access keys', path: '/marketplace/access' },
  services: { id: 'marketplace-services', label: 'My services', path: '/marketplace/services' },
  earnings: { id: 'marketplace-earnings', label: 'Earnings', path: '/marketplace/earnings' },
} as const;

export type MarketplaceTabKey = keyof typeof MARKETPLACE_TABS;

export const MARKETPLACE_TAB_IDS: readonly string[] = Object.values(MARKETPLACE_TABS).map((t) => t.id);

/** The path of a page that was split: it opens the page that took its place. Operate became My services and Earnings. */
export const MARKETPLACE_PATH_ALIASES: Readonly<Record<string, MarketplaceTabKey>> = { '/marketplace/operate': 'services' };

/** Tab ids of pages that were split or renamed, and the page that took their place: a saved or linked tab opens it. */
export const MARKETPLACE_RENAMED_TAB_IDS: Readonly<Record<string, string>> = { 'marketplace-operate': 'marketplace-services' };

/** The label a marketplace tab has now, so a tab saved under an older label reads as the page does. */
export const marketplaceTabLabel = (id: string): string | undefined => Object.values(MARKETPLACE_TABS).find((t) => t.id === id)?.label;

/** The section stays off unless enabled: opening any page with `?marketplace` turns it on in this browser. */
export const MARKETPLACE_FLAG_KEY = 'dkg-marketplace-enabled';

/**
 * Turn the section on for good when the page was opened with `?marketplace`.
 * The app calls this once as it starts, before anything renders or routes;
 * a later page without the query keeps what an earlier one turned on.
 */
export function activateMarketplaceFromUrl(search: string = window.location.search): void {
  try {
    if (new URLSearchParams(search).has('marketplace')) localStorage.setItem(MARKETPLACE_FLAG_KEY, '1');
  } catch {
    // Storage unavailable: the section stays off.
  }
}

/** Whether the section is on in this browser: a read alone, for rendering and routing. */
export function marketplaceEnabled(): boolean {
  try {
    return localStorage.getItem(MARKETPLACE_FLAG_KEY) === '1';
  } catch {
    return false;
  }
}
