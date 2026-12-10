// The marketplace section's pages and their deep-link paths. Every page opens
// in one centre tab, "NS Marketplace" (MARKETPLACE_TAB): the sidebar rows and
// in-page links switch the page inside it, and the address follows the page
// (hooks/useShellRouting). Overview is the section's own page, at its root;
// Browse, Plans and Operate hold sub-pages (subpages.ts), tabs inside the page.
import { create } from 'zustand';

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

/** Where the marketplace tab's page is kept in this browser, beside the saved workspace (stores/tabs). */
export const MARKETPLACE_PAGE_KEY = 'dkg-marketplace-page';

/** The saved page, or Overview when none is saved or the saved value isn't a page. */
export function loadMarketplacePage(storage: Pick<Storage, 'getItem'> | null = safeStorage()): MarketplacePage {
  try {
    const saved = storage?.getItem(MARKETPLACE_PAGE_KEY);
    return saved && (PAGES as string[]).includes(saved) ? (saved as MarketplacePage) : 'overview';
  } catch {
    return 'overview';
  }
}

function safeStorage(): Storage | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null;
  } catch {
    return null;
  }
}

/**
 * Which page the marketplace tab shows. The sidebar rows and in-page links set it; a marketplace
 * address sets it too, so a link wins over what was saved. It is saved with the workspace, so the
 * tab reopens on its page after a reload, even while another tab is active.
 */
export const useMarketplacePage = create<{ page: MarketplacePage; setPage: (page: MarketplacePage) => void }>((set) => ({
  page: loadMarketplacePage(),
  setPage: (page) => set({ page }),
}));
useMarketplacePage.subscribe((state, prev) => {
  if (state.page === prev.page) return;
  try {
    safeStorage()?.setItem(MARKETPLACE_PAGE_KEY, state.page);
  } catch {
    // Storage full or blocked: the tab reopens on Overview after a reload.
  }
});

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
