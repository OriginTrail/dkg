// The marketplace section's pages and their deep-link paths. Every page opens
// in one centre tab, "NS Marketplace" (MARKETPLACE_TAB): the sidebar rows and
// in-page links go to the page's address, and the address alone decides the
// page shown (lib/tabLocations remembers the last one for the tab). Overview is the section's own page, at its root;
// Browse, Plans and Operate hold sub-pages (subpages.ts), tabs inside the page.
export const MARKETPLACE_PAGES = {
  overview: { label: 'NS Marketplace', path: '/marketplace' },
  browse: { label: 'Browse', path: '/marketplace/browse' },
  plans: { label: 'Plans', path: '/marketplace/plans' },
  access: { label: 'API keys', path: '/marketplace/access' },
  operate: { label: 'Operate', path: '/marketplace/operate' },
} as const;

export type MarketplacePage = keyof typeof MARKETPLACE_PAGES;
const PAGES = Object.keys(MARKETPLACE_PAGES) as MarketplacePage[];

/** The one centre tab every marketplace page opens in. */
export const MARKETPLACE_TAB = { id: 'marketplace', label: 'NS Marketplace' } as const;

/**
 * What a screen reader hears for the tab and the sidebar section. They show the short name where
 * space is tight; this gives both, as Overview's first line does.
 */
export const MARKETPLACE_NAME = 'NeuroSymbolic Marketplace (NS Marketplace)';

/** The page a path stands for, or null when it isn't a marketplace path. */
export function marketplacePageAt(pathname: string): MarketplacePage | null {
  const path = pathname.length > 1 ? pathname.replace(/\/+$/, '') : pathname;
  return PAGES.find((k) => MARKETPLACE_PAGES[k].path === path) ?? null;
}

/** The page the marketplace tab shows: the page the address names while the tab is active, or null. The address is the one source. */
export function marketplacePageShown(activeTabId: string, pathname: string): MarketplacePage | null {
  return activeTabId === MARKETPLACE_TAB.id ? marketplacePageAt(pathname) ?? 'overview' : null;
}
