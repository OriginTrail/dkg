// @vitest-environment happy-dom
//
// lib/tabLocations: the one owner of where each tab was last, and of which
// tabs keep that address in the saved workspace snapshot across a reload.

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createTabLocations, tabLocation } from '../src/ui/lib/tabLocations.js';
import { MARKETPLACE_FLAG_KEY } from '../src/ui/marketplace/tabs.js';
import { useTabsStore } from '../src/ui/stores/tabs.js';

describe('tab locations', () => {
  beforeEach(() => {
    localStorage.setItem(MARKETPLACE_FLAG_KEY, '1');
    useTabsStore.setState({ locations: {} });
  });
  afterEach(() => localStorage.clear());

  it('opens a tab where it was last, query string included, else at its own address', () => {
    const locations = createTabLocations();
    expect(locations.of('operations')).toBe('/observability');
    locations.remember('/observability?view=traces');
    expect(locations.of('operations')).toBe('/observability?view=traces');
  });

  it('keeps only the marketplace tab\'s address in the saved workspace', () => {
    const locations = createTabLocations();
    locations.remember('/observability?view=traces');
    locations.remember('/marketplace/plans');
    expect(useTabsStore.getState().locations).toEqual({ marketplace: '/marketplace/plans' });
    // A new shell, as after a reload: the marketplace tab reopens on Plans, Observability on its own address.
    const reloaded = createTabLocations();
    expect(reloaded.of('marketplace')).toBe('/marketplace/plans');
    expect(reloaded.of('operations')).toBe('/observability');
  });

  it('ignores a saved address that doesn\'t open the tab it was saved for', () => {
    useTabsStore.setState({ locations: { marketplace: '/settings', operations: '/observability?view=logs' } });
    expect(tabLocation('marketplace')).toBe('/marketplace');
    expect(tabLocation('operations')).toBe('/observability');
  });
});
