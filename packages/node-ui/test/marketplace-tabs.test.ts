// @vitest-environment happy-dom
import { beforeEach, describe, expect, it } from 'vitest';
import { marketplacePageShown } from '../src/ui/marketplace/tabs.js';
import { pathToTab } from '../src/ui/lib/tab-routes.js';

describe('the marketplace section', () => {
  beforeEach(() => { localStorage.clear(); });

  it('is on with nothing turned on in the browser: each page routes to the one marketplace tab', () => {
    expect(pathToTab('/marketplace')).toMatchObject({ id: 'marketplace' });
    expect(pathToTab('/marketplace/plans')).toMatchObject({ id: 'marketplace' });
  });
});

describe('the page the marketplace tab shows', () => {
  it('is the page the address names while the one tab is active', () => {
    expect(marketplacePageShown('marketplace', '/marketplace/plans')).toBe('plans');
    expect(marketplacePageShown('marketplace', '/marketplace')).toBe('overview');
    expect(marketplacePageShown('marketplace', '/')).toBe('overview');
  });

  it('is null while any other tab is active', () => {
    expect(marketplacePageShown('dashboard', '/marketplace/plans')).toBeNull();
  });
});
