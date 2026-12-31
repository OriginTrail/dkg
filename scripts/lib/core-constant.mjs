#!/usr/bin/env node

import { startedDirectly } from './started-directly.mjs';

const DEFAULT_CORE_MODULE_URL = new URL('../../packages/core/dist/index.js', import.meta.url);

export function requireStringExport(moduleNamespace, exportName) {
  if (!Object.prototype.hasOwnProperty.call(moduleNamespace, exportName)) {
    throw new Error(`Core export ${exportName} is unavailable`);
  }
  const value = moduleNamespace[exportName];
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`Core export ${exportName} must be a non-empty string`);
  }
  return value;
}

export async function resolveCoreStringConstant(
  exportName,
  moduleUrl = DEFAULT_CORE_MODULE_URL,
) {
  const moduleNamespace = await import(moduleUrl.href);
  return requireStringExport(moduleNamespace, exportName);
}

async function main() {
  const exportName = process.argv[2];
  if (!exportName) {
    throw new Error('Usage: core-constant.mjs <export-name>');
  }
  process.stdout.write(await resolveCoreStringConstant(exportName));
}

if (startedDirectly(import.meta.url)) {
  main().catch((error) => {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[core-constant] ${message}`);
    process.exitCode = 1;
  });
}
