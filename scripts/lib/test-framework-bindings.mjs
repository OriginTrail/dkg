/** Canonical test API classification shared by direct imports and local fixture exports. */
export const DIRECT_BASES = new Set(['describe', 'it', 'suite', 'test']);
export const FOCUSED_ALIASES = new Set(['fit', 'fdescribe', 'ftest']);
export const LEGACY_ALIASES = new Set(['xdescribe', 'xit', 'xtest']);
const FRAMEWORKS = new Set(['vitest', '@playwright/test', 'node:test', 'bun:test']);

export const isTestFramework = (module) => FRAMEWORKS.has(module);
export const isTestApiName = (name) => DIRECT_BASES.has(name) || LEGACY_ALIASES.has(name) || FOCUSED_ALIASES.has(name);
export const frameworkTestBinding = (module, name) => isTestFramework(module) && isTestApiName(name) ? name : undefined;
