// @vitest-environment happy-dom
//
// lib/tabLocations: the one owner of where each tab was last, and of which
// tabs keep that address across a reload.

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { TAB_LOCATIONS_KEY, createTabLocations, saveTabLocations, tabLocation } from '../src/ui/lib/tabLocations.js';
import { MARKETPLACE_FLAG_KEY } from '../src/ui/marketplace/tabs.js';

const memory = (initial: Record<string, string> = {}) => {
  const items = new Map(Object.entries(initial));
  return { items, getItem: (k: string) => items.get(k) ?? null, setItem: (k: string, v: string) => { items.set(k, v); } };
};

describe('tab locations', () => {
  beforeEach(() => localStorage.setItem(MARKETPLACE_FLAG_KEY, '1'));
  afterEach(() => localStorage.clear());

  it('opens a tab where it was last, query string included, else at its own address', () => {
    const locations = createTabLocations(memory());
    expect(locations.of('operations')).toBe('/observability');
    locations.remember('/observability?view=traces');
    expect(locations.of('operations')).toBe('/observability?view=traces');
  });

  it('saves only the marketplace tab\'s address for a reload', () => {
    const storage = memory();
    const locations = createTabLocations(storage);
    locations.remember('/observability?view=traces');
    locations.remember('/marketplace/plans');
    expect(JSON.parse(storage.items.get(TAB_LOCATIONS_KEY)!)).toEqual({ marketplace: '/marketplace/plans' });
    // After a reload: the marketplace tab reopens on Plans, Observability on its own address.
    const reloaded = createTabLocations(storage);
    expect(reloaded.of('marketplace')).toBe('/marketplace/plans');
    expect(reloaded.of('operations')).toBe('/observability');
  });

  it('ignores a saved address that doesn\'t open the tab it was saved for', () => {
    expect(tabLocation('marketplace', undefined, memory({ [TAB_LOCATIONS_KEY]: JSON.stringify({ marketplace: '/settings' }) }))).toBe('/marketplace');
    expect(tabLocation('marketplace', undefined, memory({ [TAB_LOCATIONS_KEY]: 'not json' }))).toBe('/marketplace');
    expect(tabLocation('marketplace', undefined, null)).toBe('/marketplace');
    expect(tabLocation('marketplace', undefined, { getItem: () => { throw new Error('blocked'); } })).toBe('/marketplace');
  });

  it('skips tabs outside the saved set and survives blocked storage', () => {
    const storage = memory();
    saveTabLocations({ operations: '/observability?view=traces' }, storage);
    expect(storage.items.has(TAB_LOCATIONS_KEY)).toBe(false);
    expect(() => saveTabLocations({ marketplace: '/marketplace/plans' }, { getItem: () => null, setItem: () => { throw new Error('full'); } })).not.toThrow();
  });
});
