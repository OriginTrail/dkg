// @vitest-environment happy-dom
//
// Where each tab was last: one record in the tabs store, read and written by
// address through lib/tabLocations. Only the marketplace tab's entry is saved
// for a reload.

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { rememberLocation, tabLocation } from '../src/ui/lib/tabLocations.js';
import { MARKETPLACE_FLAG_KEY } from '../src/ui/marketplace/tabs.js';
import { useTabsStore } from '../src/ui/stores/tabs.js';
import { TABS_STORAGE_KEY } from '../src/ui/stores/tabsWorkspace.js';

describe('tab locations', () => {
  beforeEach(() => {
    localStorage.setItem(MARKETPLACE_FLAG_KEY, '1');
    useTabsStore.setState({ locations: {} });
  });
  afterEach(() => localStorage.clear());

  it('opens a tab where it was last, query string included, else at its own address', () => {
    expect(tabLocation('operations')).toBe('/observability');
    rememberLocation('/observability?view=traces');
    expect(tabLocation('operations')).toBe('/observability?view=traces');
    expect(useTabsStore.getState().locations).toEqual({ operations: '/observability?view=traces' });
  });

  it('saves only the marketplace tab\'s address for a reload', () => {
    rememberLocation('/observability?view=traces');
    rememberLocation('/marketplace/plans');
    expect(useTabsStore.getState().locations).toEqual({ operations: '/observability?view=traces', marketplace: '/marketplace/plans' });
    expect(JSON.parse(localStorage.getItem(TABS_STORAGE_KEY)!).locations).toEqual({ marketplace: '/marketplace/plans' });
  });

  it('ignores an address that isn\'t a tab, and one that no longer opens its tab', () => {
    rememberLocation('/no-such-place');
    expect(useTabsStore.getState().locations).toEqual({});
    useTabsStore.setState({ locations: { marketplace: '/settings' } });
    expect(tabLocation('marketplace')).toBe('/marketplace');
  });
});
