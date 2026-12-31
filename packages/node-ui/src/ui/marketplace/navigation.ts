/**
 * Going to a marketplace page, from the sidebar or a link inside the section. Every page is the
 * one marketplace tab at the page's own address, so going there is a router navigation: the shell
 * routing (hooks/useShellRouting) opens the tab on that page and shows it, and Back returns to the
 * page before. Choosing the page already on show leaves the address as it is and shows the page
 * again. A sub-page, when named, is chosen first, so the page opens on it.
 */
import { useLocation, useNavigate } from 'react-router-dom';
import { useLayoutStore } from '../stores/layout.js';
import { MARKETPLACE_PAGES, type MarketplacePage } from './tabs.js';
import { useSubpages, type Subpage, type SubpageParent } from './subpages.js';

export function useMarketplaceNav(): <T extends MarketplacePage>(page: T, sub?: T extends SubpageParent ? Subpage<T> : never) => void {
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const openSubpage = useSubpages((s) => s.open);
  return (page, sub) => {
    if (sub !== undefined && (page === 'browse' || page === 'plans' || page === 'operate')) openSubpage(page as SubpageParent, sub as never);
    const path = MARKETPLACE_PAGES[page].path;
    if (path === pathname) useLayoutStore.getState().revealCentre();
    else navigate(path);
  };
}
