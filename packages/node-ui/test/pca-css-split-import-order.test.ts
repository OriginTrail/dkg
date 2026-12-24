import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const here = fileURLToPath(new URL('.', import.meta.url));
const uiDir = resolve(here, '../src/ui');

const EXPECTED_PCA_ORDER = [
  './styles/26-pca-primitives.css',
  './styles/26-pca-overview-cards.css',
  './styles/26-pca-shell-dashboard.css',
  './styles/26-pca-modals-detail.css',
  './styles/26-pca-publish-eligibility.css',
];

/** The ordered list of `@import '<path>';` targets in styles.css. */
function stylesCssImports(): string[] {
  const css = readFileSync(resolve(uiDir, 'styles.css'), 'utf8');
  return [...css.matchAll(/@import\s+(?:url\()?['"]([^'"]+)['"]\)?\s*;/g)].map((m) => m[1]);
}

describe('PCA CSS split — styles.css import order (#1354)', () => {
  const imports = stylesCssImports();
  const pcaImports = imports.filter((p) => p.includes('26-pca'));

  it('imports every PCA split file in cascade order', () => {
    expect(pcaImports).toEqual(EXPECTED_PCA_ORDER);
  });

  it('keeps compact and responsive controls with their owning surfaces', () => {
    const css = (name: string) => readFileSync(resolve(uiDir, `styles/26-${name}.css`), 'utf8');
    expect(css('wallet-primitives')).toContain('.v10-wallet-connect.compact .v10-wallet-note');
    expect(css('pca-primitives')).toMatch(/\.v10-pca-handshake-copyall\s*\{[^}]*margin-top: var\(--space-8\)/);
    expect(css('pca-overview-cards')).toContain('[data-narrow] .v10-pca-section-head > .v10-pca-overview-cta-group');
    expect(css('pca-modals-detail')).toContain('@container pca-node-picker (max-width: 560px)');
    expect(css('pca-modals-detail')).toMatch(/\.v10-pca-create-section\s*\{\s*margin-bottom: 0;/);
  });

  it('loads node identity-wallet styles as an independent feature layer', () => {
    const identityIdx = imports.indexOf('./styles/26-identity-wallets.css');
    const walletIdx = imports.indexOf('./styles/26-wallet-primitives.css');
    expect(walletIdx).toBeGreaterThanOrEqual(0);
    expect(identityIdx).toBeGreaterThan(walletIdx);
  });

  it('no longer imports (or ships) the pre-split monolithic 26-pca.css', () => {
    expect(imports).not.toContain('./styles/26-pca.css');
    expect(existsSync(resolve(uiDir, 'styles/26-pca.css'))).toBe(false);
  });

  it('every imported PCA split file is reachable on disk', () => {
    for (const rel of EXPECTED_PCA_ORDER) {
      expect(existsSync(resolve(uiDir, rel))).toBe(true);
    }
  });

  it('keeps the PCA layer after the base theme so it can consume theme vars', () => {
    // 00-theme.css defines the --text-*/--bg-* custom properties the PCA files
    // only consume; the whole PCA block must load after it.
    const themeIdx = imports.indexOf('./styles/00-theme.css');
    const firstPcaIdx = imports.indexOf(EXPECTED_PCA_ORDER[0]);
    expect(themeIdx).toBeGreaterThanOrEqual(0);
    expect(firstPcaIdx).toBeGreaterThan(themeIdx);
  });
});
