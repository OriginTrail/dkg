// The marketplace section's pages and their deep-link paths. Every page opens
// in one centre tab, "NS Marketplace" (MARKETPLACE_TAB): the sidebar rows and
// in-page links go to the page's address, and the address alone decides the
// page shown (hooks/useShellRouting remembers the last one for the tab). Overview is the section's own page, at its root;
// Browse, Plans and Operate hold sub-pages (subpages.ts), tabs inside the page.
export const MARKETPLACE_TABS = {
  overview: { id: 'marketplace', label: 'NS Marketplace', path: '/marketplace' },
  browse: { id: 'marketplace-browse', label: 'Browse', path: '/marketplace/browse' },
  plans: { id: 'marketplace-plans', label: 'Plans', path: '/marketplace/plans' },
  access: { id: 'marketplace-access', label: 'Access', path: '/marketplace/access' },
  operate: { id: 'marketplace-operate', label: 'Operate', path: '/marketplace/operate' },
} as const;

export type MarketplacePage = keyof typeof MARKETPLACE_TABS;
const PAGES = Object.keys(MARKETPLACE_TABS) as MarketplacePage[];

/** The one centre tab every marketplace page opens in. */
export const MARKETPLACE_TAB = { id: MARKETPLACE_TABS.overview.id, label: MARKETPLACE_TABS.overview.label } as const;

/**
 * Every id a marketplace tab has had. Before one tab, each page had its own:
 * a workspace saved then can still hold them, and they open their page.
 */
export const MARKETPLACE_TAB_IDS: readonly string[] = Object.values(MARKETPLACE_TABS).map((t) => t.id);

/** The page a marketplace tab id stands for: a page's old tab, or null for any other tab. The one tab's id is Overview's. */
export function marketplacePageOfTabId(id: string): MarketplacePage | null {
  return PAGES.find((k) => MARKETPLACE_TABS[k].id === id) ?? null;
}

/** The page a path stands for, or null when it isn't a marketplace path. */
export function marketplacePageAt(pathname: string): MarketplacePage | null {
  const path = pathname.length > 1 ? pathname.replace(/\/+$/, '') : pathname;
  return PAGES.find((k) => MARKETPLACE_TABS[k].path === path) ?? null;
}

/**
 * The page the marketplace tab shows: the page the address names while the tab is active, or a
 * page's old tab's own page. Null when another tab is active. The address is the one source.
 */
export function marketplacePageShown(activeTabId: string, pathname: string): MarketplacePage | null {
  const page = marketplacePageOfTabId(activeTabId);
  if (page !== 'overview') return page;
  return marketplacePageAt(pathname) ?? 'overview';
}

/** Where the marketplace tab's last page is kept in this browser, so it reopens there after a reload. */
export const MARKETPLACE_PAGE_KEY = 'dkg-marketplace-page';

/** The last page saved, or Overview when none is saved or the saved value isn't a page. */
export function loadMarketplacePage(storage: Pick<Storage, 'getItem'> | null = safeStorage()): MarketplacePage {
  try {
    const saved = storage?.getItem(MARKETPLACE_PAGE_KEY);
    return saved && (PAGES as string[]).includes(saved) ? (saved as MarketplacePage) : 'overview';
  } catch {
    return 'overview';
  }
}

/** Keep the page the marketplace tab is on; hooks/useShellRouting calls it as the address changes. */
export function saveMarketplacePage(page: MarketplacePage, storage: Pick<Storage, 'setItem'> | null = safeStorage()): void {
  try {
    storage?.setItem(MARKETPLACE_PAGE_KEY, page);
  } catch {
    // Storage full or blocked: the tab reopens on Overview after a reload.
  }
}

function safeStorage(): Storage | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null;
  } catch {
    return null;
  }
}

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
