/**
 * Web address ⇄ centre tab id. Every tab has an address, so refresh, back,
 * forward and bookmarks all land on the same tab (DESIGN.md · Navigation).
 *
 * Places get short paths; things you open get readable paths with their id.
 * Anything else round-trips through `/open/<encoded tab id>`.
 */
import { PLACES, decodeTabId, type PlaceId } from './tab-target.js';
import { MARKETPLACE_TAB, MARKETPLACE_TABS, marketplaceEnabled, marketplacePageAt, type MarketplacePage } from '../marketplace/tabs.js';

/** A tab and, for the marketplace tab, the page the address names. */
export interface TabRoute { id: string; label: string; page?: MarketplacePage }

const PLACE_BY_PATH = new Map<string, PlaceId>((Object.keys(PLACES) as PlaceId[]).map((id) => [PLACES[id].path, id]));
/** Legacy paths that still land on a place. */
const ALIASES: Record<string, PlaceId> = { '/operations': 'operations' };

// Keep ':' readable in paths (it's valid in a path segment).
const enc = (s: string) => encodeURIComponent(s).replace(/%3A/gi, ':');
const dec = (s: string) => { try { return decodeURIComponent(s); } catch { return s; } };

/**
 * A tab's address. The marketplace tab's depends on its page, given explicitly (Overview when
 * none is); the shell routing supplies the page the tab was last on (hooks/useShellRouting).
 */
export function tabIdToPath(id: string, marketplacePage: MarketplacePage = 'overview'): string {
  if (id === MARKETPLACE_TAB.id) return MARKETPLACE_TABS[marketplacePage].path;
  const t = decodeTabId(id);
  switch (t.kind) {
    case 'place': return PLACES[t.id].path;
    case 'graph': return `/graph/${enc(t.contextGraphId)}`;
    case 'conviction': if (/^\d+$/.test(t.accountId)) return `/pca/${t.accountId}`; break;
    case 'agent': return `/agent/${enc(t.contextGraphId)}/${enc(t.slug)}`;
    default: break;
  }
  return `/open/${enc(id)}`;
}

/** The tab a path stands for, or null when the path isn't a tab. */
export function pathToTab(pathname: string): TabRoute | null {
  const path = pathname.length > 1 ? pathname.replace(/\/+$/, '') : pathname;
  const place = PLACE_BY_PATH.get(path) ?? ALIASES[path];
  if (place) return { id: place, label: PLACES[place].label };
  // Every marketplace page is the one marketplace tab; it routes only once the section is enabled.
  const page = marketplacePageAt(path);
  if (page) return marketplaceEnabled() ? { ...MARKETPLACE_TAB, page } : null;
  let m = /^\/graph\/([^/]+)$/.exec(path);
  if (m) { const cg = dec(m[1]); return { id: `project:${cg}`, label: cg.slice(0, 16) }; }
  m = /^\/pca\/(\d+)$/.exec(path);
  if (m) return { id: `conviction:${m[1]}`, label: `PCA #${m[1]}` };
  m = /^\/agent\/([^/]+)\/([^/]+)$/.exec(path);
  if (m) { const slug = dec(m[2]); return { id: `agent:${dec(m[1])}|${slug}`, label: `@ ${slug.slice(0, 16)}` }; }
  m = /^\/open\/(.+)$/.exec(path);
  if (m) { const id = dec(m[1]); return { id, label: id.split(/[:|]/).pop()?.slice(0, 24) || id }; }
  return null;
}
